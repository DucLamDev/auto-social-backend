const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
let browser, accountAuthStep;
before(async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../browser-extension/auth-actions.js'), 'utf8');
  ({ accountAuthStep } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));
  browser = await chromium.launch();
});
after(async () => browser?.close());
const job = { targetOrigin: 'https://forum.test', openUrl: 'https://forum.test/new-topic', recipe: { engine: 'xenforo' },
  auth: { provider: 'password', expectedUsername: 'alice', loginUsername: 'alice@example.test', autoLogin: true, autoTotp: true } };
async function pageAt(url, html) { const page = await browser.newPage(); await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html })); await page.goto(url); return page; }

test('Tinhte verifies the own profile button rather than another author avatar', async () => {
  const page = await pageAt('https://tinhte.vn/editorv2/create/767/', '<header><button class="profile-button"><img alt="alice" src="data:image/svg+xml,%3Csvg xmlns=\"http://www.w3.org/2000/svg\"/%3E" style="width:30px;height:30px"></button></header><article><img alt="bob"></article>');
  const scoped = { ...job, targetOrigin: 'https://tinhte.vn', recipe: { engine: 'tinhte' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.locator('header img').evaluate(n => n.alt = 'bob');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Pixelfed opens the own user menu and verifies its profile link', async () => {
  const page = await pageAt('https://pixelfed.social/i/web', '<nav><div class="nav-item dropdown"><a href="/i/web" class="nav-link dropdown-toggle" role="button" aria-expanded="false">User Menu</a><div class="dropdown-menu" style="display:none"><a href="/alice">Profile</a></div></div></nav>');
  const scoped = { ...job, targetOrigin: 'https://pixelfed.social', recipe: { engine: 'pixelfed' } };
  try {
    await page.evaluate(() => { document.querySelector('[role=button]').onclick = e => { e.preventDefault(); e.currentTarget.setAttribute('aria-expanded','true'); document.querySelector('.dropdown-menu').style.display='block'; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'accountMenu');
    await page.evaluate(accountAuthStep, { job: scoped, action: 'accountMenu' });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('Pixelfed verifies its authenticated API identity without opening menus or using a feed author', async () => {
  const page = await pageAt('https://pixelfed.social/i/web', '<article><a href="/bob">@bob</a></article>');
  const scoped = { ...job, targetOrigin: 'https://pixelfed.social', recipe: { engine: 'pixelfed' } };
  try {
    await page.route('**/api/pixelfed/v1/accounts/verify_credentials', route => route.fulfill({ json: { id: '123', username: 'alice' } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.route('**/api/pixelfed/v1/accounts/verify_credentials', route => route.fulfill({ json: { id: '456', username: 'bob' } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Vivaldi follows its offered SSO link and does not fill Google credentials there', async () => {
  const page = await pageAt('https://social.vivaldi.net/auth/sign_in', '<a href="https://login.vivaldi.net/profile/">vivaldi.net</a>');
  try {
    const scoped = { ...job, targetOrigin: 'https://social.vivaldi.net', recipe: { engine: 'mastodon' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'sso');
  } finally { await page.close(); }
});

test('Mastodon redesign uses the own footer card and rejects another signed-in account', async () => {
  const page = await pageAt('https://mastodon.social/home', '<nav><footer><a class="_accountLink_123" href="/@alice">Alice @alice</a><a href="/@bob/packs">Starter packs</a></footer></nav><article><a href="/@bob">Bob</a></article>');
  const scoped = { ...job, targetOrigin: 'https://mastodon.social', recipe: { engine: 'mastodon' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.locator('a[class*="accountLink"]').evaluate(n => n.href = '/@bob');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Vivaldi verifies the composer account, not the starter packs navigation link', async () => {
  const page = await pageAt('https://social.vivaldi.net/start', '<div class="navigation-panel"><a href="/@alice/packs">Gói khởi đầu</a></div><div class="navigation-bar"><a class="account__display-name" href="/@alice">Display name @alice</a></div><article><a href="/@bob">bob</a></article>');
  const scoped = { ...job, targetOrigin: 'https://social.vivaldi.net', recipe: { engine: 'mastodon' }, auth: { ...job.auth, profileUrl: 'https://social.vivaldi.net/@alice' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.locator('.navigation-bar').evaluate(n => n.remove());
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'unknown');
  } finally { await page.close(); }
});

test('Discuit recognizes its own navbar username and excludes a feed author', async () => {
  const page = await pageAt('https://discuit.org/', '<nav><a href="/@alice/bookmarks">Bookmarks</a></nav><div class="navbar-profile"><span class="navbar-name">@alice</span></div><article><a href="/@bob">bob</a></article>');
  const scoped = { ...job, targetOrigin: 'https://discuit.org', recipe: { engine: 'discuit' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.locator('.navbar-name').evaluate(n => n.textContent = '@bob');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
    await page.locator('.navbar-profile').evaluate(n => n.remove());
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'unknown');
  } finally { await page.close(); }
});

test('Discuit reads the signed-in user from its API when the navbar name is hidden, and a feed post about passwords is not a rejection', async () => {
  // A narrow window hides the navbar name; the feed talks about a "wrong password".
  const html = '<nav><a href="/@alice/bookmarks">Bookmarks</a></nav><div class="navbar-profile"><span class="navbar-name" style="display:none">@alice</span></div><article><h2>Wrong password on my server again</h2><p>Invalid credentials after the update.</p><a href="/@bob">bob</a></article>';
  const page = await browser.newPage();
  let user = { username: 'alice' };
  await page.route('**/*', route => new URL(route.request().url()).pathname === '/api/_initial'
    ? route.fulfill({ json: { user, communities: [] } }) : route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('https://discuit.org/');
  const scoped = { ...job, targetOrigin: 'https://discuit.org', recipe: { engine: 'discuit' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    user = { username: 'bob' };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
    // Signed out and no login form shown: never "credentials rejected".
    user = null;
    const result = await page.evaluate(accountAuthStep, { job: scoped, action: 'password', payload: { username: 'alice', password: 'fixture' } }); // vpsttt-secretscan: ignore
    assert.notEqual(result.state, 'challenge', result.message);
  } finally { await page.close(); }
});

test('Blogger opens its "Đăng nhập" link outside any header, then verifies the Google account email of the dashboard', async () => {
  const google = { ...job, targetOrigin: 'https://www.blogger.com', recipe: { engine: 'blogger' }, auth: { ...job.auth, provider: 'google', loginUsername: 'owner@example.test', expectedUsername: 'vpsttt' } };
  let page = await pageAt('https://www.blogger.com/about/', '<header class="header"><img alt="Blogger"></header><div class="sign-in-wrap"><a href="/go/signin?hl=vi" class="sign-in ga-header-sign-in" style="text-transform:uppercase"> <span>Đăng nhập</span> </a></div><a href="/onboarding" class="cta">Tạo blog của bạn</a>');
  try {
    await page.evaluate(() => { document.querySelector('.sign-in').onclick = event => { event.preventDefault(); window.opened = true; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: google })).state, 'openLogin');
    assert.equal((await page.evaluate(accountAuthStep, { job: google, action: 'openLogin' })).state, 'submitted');
    assert.equal(await page.evaluate(() => window.opened), true);
  } finally { await page.close(); }
  const dashboard = email => `<header><a aria-label="Tài khoản Google: Huy Nguyễn  (${email})" href="https://accounts.google.com/SignOutOptions"><img alt=""></a></header><main><a href="https://www.blogger.com/profile/123">Bài của tác giả khác</a></main>`;
  page = await pageAt('https://www.blogger.com/blog/posts/123', dashboard('Owner@Example.test'));
  try {
    const result = await page.evaluate(accountAuthStep, { job: google });
    assert.equal(result.state, 'authenticated');
    assert.equal(result.verifiedGoogleIdentity, true);
    assert.equal(result.detectedUsername, 'vpsttt');
    await page.evaluate(html => { document.body.innerHTML = html; }, dashboard('someone.else@example.test'));
    assert.equal((await page.evaluate(accountAuthStep, { job: google })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Warrior Forum: never presses its login or Google buttons (its terms forbid automation), and a signed-in page goes on to the profile check', async () => {
  const google = { ...job, targetOrigin: 'https://www.warriorforum.com', recipe: { engine: 'xenforo' }, auth: { ...job.auth, provider: 'google', loginUsername: 'owner@example.test' } };
  let page = await pageAt('https://www.warriorforum.com/', '<div class="modal"><button class="fb">Continue with Facebook</button><button class="google">Continue with Google</button><input name="username" placeholder="Username"><input type="password" placeholder="Password"><button disabled>Log in</button></div>');
  try {
    await page.evaluate(() => { for (const button of document.querySelectorAll('button')) button.onclick = () => { window.clicked = button.innerText; }; });
    for (const action of [undefined, 'google', 'password', 'openLogin']) {
      const result = await page.evaluate(accountAuthStep, { job: google, action, payload: { username: 'a', password: 'b' } });
      assert.equal(result.state, 'challenge');
      assert.match(result.message, /cấm bot/);
    }
    assert.equal(await page.evaluate(() => window.clicked), undefined);
    assert.equal(await page.locator('input[type=password]').inputValue(), '');
  } finally { await page.close(); }
  page = await pageAt('https://www.warriorforum.com/', '<header><a href="/members/someone.html">Latest member</a></header><main>Welcome back</main>');
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: google })).state, 'unknown');
  } finally { await page.close(); }
});

test('Lemmy opens only the own account dropdown and reads its profile handle', async () => {
  const page = await pageAt('https://lemmy.world/', '<nav><li id="dropdownUser"><button class="dropdown-toggle">Display name</button><ul hidden><li><a href="/u/alice">Tài khoản</a></li></ul></li></nav><article><a href="/u/bob">bob</a></article>');
  const scoped = { ...job, targetOrigin: 'https://lemmy.world', recipe: { engine: 'lemmy' }, auth: { ...job.auth, autoLogin: false } };
  try {
    await page.evaluate(() => document.querySelector('#dropdownUser button').onclick = () => document.querySelector('ul').hidden = false);
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'accountMenu');
    await page.evaluate(accountAuthStep, { job: scoped, action: 'accountMenu' });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('Discuit surfaces a rejected credential and never submits it again', async () => {
  const page = await pageAt('https://discuit.org/login', '<form><input autocomplete="username"><input type="password"><button type="submit">Log in</button></form><p>Username and password do not match.</p>');
  try {
    const result = await page.evaluate(accountAuthStep, { job: { ...job, targetOrigin: 'https://discuit.org' }, action: 'password', payload: { username: 'alice', password: 'fixture' } });
    assert.equal(result.state, 'challenge');
    assert.equal(await page.locator('input[type=password]').inputValue(), '');
  } finally { await page.close(); }
});

test('Discourse reports rejected credentials and activation requirements before submitting again', async () => {
  const page = await pageAt('https://forum.test/login', '<div id="login-alert">Incorrect username, email or password</div><input type="password">');
  const scoped = { ...job, targetOrigin: 'https://forum.test', recipe: { engine: 'discourse' } };
  try {
    let result = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(result.state, 'challenge'); assert.match(result.message, /mật khẩu/);
    await page.locator('#login-alert').evaluate(n => n.textContent = 'Không đúng tài khoản, email hoặc mật khẩu');
    result = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(result.state, 'challenge'); assert.match(result.message, /mật khẩu/);
    await page.locator('#login-alert').evaluate(n => n.textContent = "You can't log in yet. We previously sent an activation email to you.");
    result = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(result.state, 'challenge'); assert.match(result.message, /kích hoạt/);
  } finally { await page.close(); }
});

test('Minds verifies the sidebar own profile rather than feed authors', async () => {
  const page = await pageAt('https://www.minds.com/newsfeed/subscriptions/latest', '<nav><ul class="m-sidebarNavigation__list"><li><a href="/alice"><img style="width:25px;height:25px" alt="">@alice</a></li></ul></nav><article><a href="/bob">@bob</a></article>');
  try { assert.equal((await page.evaluate(accountAuthStep, { job: { ...job, targetOrigin: 'https://www.minds.com' } })).state, 'authenticated'); }
  finally { await page.close(); }
});

test('Discourse accepts the owner email mapping but never another email or only a similar display name', async () => {
  const page = await pageAt('https://forum.test/', '<header></header>');
  const scoped = { ...job, kind: 'LOGIN_CHECK', recipe: { engine: 'discourse' }, auth: { ...job.auth, expectedUsername: 'company', allowIdentityByEmail: true } };
  try {
    await page.route('**/session/current.json', route => route.fulfill({ json: { current_user: { username: 'different-display-name', email: 'alice@example.test' } } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.route('**/session/current.json', route => route.fulfill({ json: { current_user: { username: 'different-display-name', email: 'other@example.test' } } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Discourse verifies an alias using only the current user email endpoint', async () => {
  const page = await pageAt('https://forum.test/', '<header></header>');
  const scoped = { ...job, kind: 'LOGIN_CHECK', recipe: { engine: 'discourse' }, auth: { ...job.auth, expectedUsername: 'company', allowIdentityByEmail: true } };
  try {
    await page.route('**/session/current.json', route => route.fulfill({ json: { current_user: { username: 'alias' } } }));
    await page.route('**/u/alias/emails.json', route => route.fulfill({ json: { email: 'alice@example.test' } }));
    const result = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(result.state, 'authenticated');
    assert.ok(!JSON.stringify(result).includes('alice@example.test'));
  } finally { await page.close(); }
});

test('Differ resolves its own /me canonical profile, never a suggested author', async () => {
  const page = await pageAt('https://differ.blog/', '<div class="dropdown"><div class="avatar" role="button">Account</div></div>');
  try {
    await page.route('**/me', route => route.fulfill({ contentType: 'text/html', body: '<link rel="canonical" href="https://differ.blog/@alice"><a href="/@bob">Suggested author</a>' }));
    const scoped = { ...job, targetOrigin: 'https://differ.blog', recipe: { engine: 'generic' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.route('**/me', route => route.fulfill({ contentType: 'text/html', body: '<link rel="canonical" href="https://differ.blog/@bob"><a href="/@alice">Suggested author</a>' }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('DEV opens its account menu and reads the handle from the own profile link', async () => {
  const page = await pageAt('https://dev.to/', '<header><button aria-label="Navigation menu" aria-expanded="false">Menu</button><a id="crayons-header__menu__profile__link" style="display:none" href="/alice">Display name</a></header>');
  try {
    await page.evaluate(() => { document.querySelector('button').onclick = e => { e.currentTarget.setAttribute('aria-expanded','true'); document.querySelector('a').style.display='block'; }; });
    const scoped = { ...job, targetOrigin: 'https://dev.to', recipe: { engine: 'devto' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'accountMenu');
    await page.evaluate(accountAuthStep, { job: scoped, action: 'accountMenu' });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('DEV verifies the signed-in bootstrap identity without opening a menu', async () => {
  const page = await pageAt('https://dev.to/', '<body data-user=\'{"username":"alice"}\'><article><a href="/bob">Bob</a></article></body>');
  try {
    const scoped = { ...job, targetOrigin: 'https://dev.to', recipe: { engine: 'devto' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.evaluate(() => document.body.setAttribute('data-user', '{"username":"bob"}'));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Pixelfed resolves a numeric own-profile ID before comparing the username', async () => {
  const page = await pageAt('https://pixelfed.social/i/web', '<nav><a href="/i/web/profile/12345">Profile</a></nav>');
  try {
    await page.route('**/api/v1/accounts/12345', route => route.fulfill({ json: { id: '12345', username: 'alice' } }));
    const scoped = { ...job, targetOrigin: 'https://pixelfed.social', recipe: { engine: 'pixelfed' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.route('**/api/v1/accounts/12345', route => route.fulfill({ json: { id: '67890', username: 'alice' } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'challenge');
  } finally { await page.close(); }
});

test('checks the logged-in identity and refuses a different account before typing', async () => {
  const page = await pageAt('https://forum.test/', '<a class="p-navgroup-link--user"><span class="p-navgroup-linkText">bob</span></a><input type="password">');
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'mismatch');
    await page.locator('.p-navgroup-linkText').evaluate(node => { node.textContent = 'alice'; });
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'authenticated');
  } finally { await page.close(); }
});

test('fills a direct password then TOTP, without returning either secret', async () => {
  const page = await pageAt('https://forum.test/login', '<form><input name="username"><input type="password"><button type="submit" disabled>Log in</button></form>');
  try {
    await page.evaluate(() => { document.querySelector('form').oninput = () => { document.querySelector('button').disabled = ![...document.querySelectorAll('input')].every(x => x.value); }; document.querySelector('form').onsubmit = event => { event.preventDefault(); window.received = [...document.querySelectorAll('input')].map(x => x.value); }; });
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'password');
    const result = await page.evaluate(accountAuthStep, { job, action: 'password', expectedPageUrl: page.url(), payload: { username: 'alice@example.test', password: 'fixture-password' } });
    assert.equal(result.state, 'submitted'); assert.ok(!JSON.stringify(result).includes('fixture-password'));
    assert.deepEqual(await page.evaluate(() => window.received), ['alice@example.test', 'fixture-password']);
    await page.evaluate(() => { document.body.innerHTML = '<form><input name="second_factor_token"><button type="submit">Verify</button></form>'; document.querySelector('form').onsubmit = event => { event.preventDefault(); window.code = document.querySelector('input').value; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'totp');
    assert.equal((await page.evaluate(accountAuthStep, { job, action: 'totp', payload: { code: '123456', expiresAt: Date.now() + 20_000 } })).state, 'submitted');
    assert.equal(await page.evaluate(() => window.code), '123456');
  } finally { await page.close(); }
});

test('Google credentials are never filled into the social password form', async () => {
  const page = await pageAt('https://forum.test/login', '<form><input name="username"><input type="password"><button>Log in</button></form><button id="google">Continue with Google</button>');
  try {
    const googleJob = { ...job, auth: { ...job.auth, provider: 'google' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob, action: 'password', payload: { username: 'alice@example.test', password: 'fixture-password' } })).state, 'google');
    assert.equal(await page.locator('input[type=password]').inputValue(), '');
  } finally { await page.close(); }
});

test('Google chooser selects only the configured account and uses its authenticator step', async () => {
  const page = await pageAt('https://accounts.google.com/AccountChooser', '<button data-identifier="bob@example.test">Bob</button><button data-identifier="alice@example.test">Alice</button>');
  try {
    const googleJob = { ...job, auth: { ...job.auth, provider: 'google' } };
    await page.evaluate(() => { for (const b of document.querySelectorAll('button')) b.onclick = () => { window.selected = b.dataset.identifier; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob })).state, 'chooser');
    await page.evaluate(accountAuthStep, { job: googleJob, action: 'choose' });
    assert.equal(await page.evaluate(() => window.selected), 'alice@example.test');
    await page.evaluate(() => { document.body.innerHTML = '<span id="profileIdentifier">bob@example.test</span><input type="password"><div id="passwordNext"><button>Next</button></div>'; });
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob, action: 'password', payload: { password: 'fixture-password' } })).state, 'mismatch');
    await page.evaluate(() => { document.body.innerHTML = '<span id="profileIdentifier">alice@example.test</span><input name="totpPin" id="totpPin"><div id="totpNext"><button>Next</button></div>'; document.querySelector('button').onclick = () => { window.code = document.querySelector('input').value; }; });
    await page.evaluate(accountAuthStep, { job: googleJob, action: 'totp', payload: { code: '123456', expiresAt: Date.now() + 20_000 } });
    assert.equal(await page.evaluate(() => window.code), '123456');
  } finally { await page.close(); }
});

test('refuses unrecognized SMS/device prompts, expired codes and navigation to another origin', async () => {
  const page = await pageAt('https://forum.test/login', '<p>Enter the code from your text message</p><input autocomplete="one-time-code"><button>Verify</button>');
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'challenge');
    await page.evaluate(() => { document.body.innerHTML = '<input name="second_factor_token"><button>Verify</button>'; });
    assert.equal((await page.evaluate(accountAuthStep, { job, action: 'totp', payload: { code: '123456', expiresAt: 1 } })).state, 'challenge');
    assert.equal(await page.locator('input').inputValue(), '');
    assert.equal((await page.evaluate(accountAuthStep, { job, expectedPageUrl: 'https://forum.test/old-page', action: 'password', payload: { password: 'fixture-password' } })).state, 'changed');
    await page.goto('https://evil.test/');
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'challenge');
  } finally { await page.close(); }
});

test('Google phone prompt switches to an offered Authenticator method before requesting a code', async () => {
  const page = await pageAt('https://accounts.google.com/challenge', '<p>Check your phone to verify it is you</p><button>Try another way</button>');
  const googleJob = { ...job, auth: { ...job.auth, provider: 'google' } };
  try {
    await page.evaluate(() => { document.querySelector('button').onclick = () => { document.body.innerHTML = '<button>Get a verification code from the Google Authenticator app</button>'; document.querySelector('button').onclick = () => { document.body.innerHTML = '<input id="totpPin"><div id="totpNext"><button>Next</button></div>'; }; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob })).state, 'alternate');
    await page.evaluate(accountAuthStep, { job: googleJob, action: 'alternate' });
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob })).state, 'totpChoice');
    await page.evaluate(accountAuthStep, { job: googleJob, action: 'totpChoice' });
    assert.equal((await page.evaluate(accountAuthStep, { job: googleJob })).state, 'totp');
  } finally { await page.close(); }
});

test('Google account discovery requires proof of the selected Google identity', async () => {
  const page = await pageAt('https://forum.test/', '<nav><a href="/@old-account">old-account</a></nav>');
  try {
    const discoveryJob = { ...job, kind: 'LOGIN_CHECK', auth: { ...job.auth, provider: 'google', expectedUsername: '', discoverIdentity: true } };
    assert.equal((await page.evaluate(accountAuthStep, { job: discoveryJob })).state, 'challenge');
    const verified = await page.evaluate(accountAuthStep, { job: { ...discoveryJob, authIdentityVerified: true } });
    assert.equal(verified.state, 'authenticated');
    assert.equal(verified.detectedUsername, 'old-account');
  } finally { await page.close(); }
});

test('reports a Vietnamese rejected TOTP before issuing or filling another code', async () => {
  const page = await pageAt('https://accounts.google.com/challenge/totp', '<p>Sai mã. Hãy thử lại.</p><input id="totpPin" aria-invalid="true"><div id="totpNext"><button>Tiếp theo</button></div>');
  try {
    const result = await page.evaluate(accountAuthStep, { job: { ...job, auth: { ...job.auth, provider: 'google' } }, action: 'totp', payload: { code: '123456', expiresAt: Date.now() + 20000 } });
    assert.equal(result.state, 'challenge'); assert.equal(result.googleBlocked, true);
    assert.equal(await page.locator('#totpPin').inputValue(), '');
    assert.ok(!JSON.stringify(result).includes('123456'));
  } finally { await page.close(); }
});

test('Quora: fills email and password and presses its Login button, which stays disabled until both are filled (no <form>)', async () => {
  const quora = '<div class="login"><div class="left"><button>Continue with Google</button><button>Continue with Facebook</button><div role="button">Sign up with email</div></div>'
    + '<div class="right"><div>Login</div><label for="email">Email</label><input id="email" name="email" type="email" placeholder="Your email">'
    + '<label for="password">Password</label><input id="password" name="password" type="password" placeholder="Your password">'
    + '<a>Forgot password?</a><button class="q-click-wrapper" disabled><div>Login</div></button></div></div>';
  const scoped = { ...job, targetOrigin: 'https://www.quora.com', openUrl: 'https://www.quora.com/', recipe: { engine: 'quora' } };
  for (const button of ['', 'puppeteer_test_login_button']) {
    const page = await pageAt('https://www.quora.com/', quora.replace('q-click-wrapper', `q-click-wrapper ${button}`));
    try {
      await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input')], login = document.querySelector('.right button');
        for (const input of inputs) input.addEventListener('input', () => { login.disabled = !inputs.every(x => x.value); });
        login.onclick = () => { window.received = inputs.map(x => x.value); };
        document.querySelector('.left button').onclick = () => { window.google = true; };
      });
      assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'password');
      const result = await page.evaluate(accountAuthStep, { job: scoped, action: 'password', expectedPageUrl: page.url(), payload: { username: 'alice@example.test', password: 'fixture-password' } }); // vpsttt-secretscan: ignore
      assert.equal(result.state, 'submitted', result.message);
      assert.deepEqual(await page.evaluate(() => window.received), ['alice@example.test', 'fixture-password']); // vpsttt-secretscan: ignore
      assert.equal(await page.evaluate(() => window.google), undefined);
    } finally { await page.close(); }
  }
});

test('a login button that never turns on after filling is reported, not clicked', async () => {
  const page = await pageAt('https://www.quora.com/', '<div><input name="email" type="email"><input type="password"><button disabled>Login</button></div>');
  const scoped = { ...job, targetOrigin: 'https://www.quora.com', recipe: { engine: 'quora' } };
  try {
    const result = await page.evaluate(accountAuthStep, { job: scoped, action: 'password', expectedPageUrl: page.url(), payload: { username: 'alice@example.test', password: 'fixture-password' } }); // vpsttt-secretscan: ignore
    assert.equal(result.state, 'challenge');
    assert.match(result.message, /chưa được bật sau khi điền/);
  } finally { await page.close(); }
});

test('a missing submit button is a platform flow issue, not a Google verification failure', async () => {
  const page = await pageAt('https://accounts.google.com/login', '<input id="identifierId">');
  try {
    const result = await page.evaluate(accountAuthStep, { job: { ...job, auth: { ...job.auth, provider: 'google' } }, action: 'identifier', payload: { username: 'alice@example.test' } });
    assert.equal(result.state, 'challenge'); assert.equal(result.googleBlocked, false);
  } finally { await page.close(); }
});

test('Stack Exchange verifies the account ID, not a reputation label or another user with the same name', async () => {
  const page = await pageAt('https://serverfault.com/', '<header class="s-topbar"><a class="s-user-card" href="/users/123/vpsttt">VPSTTT<br>1, 1 reputation</a></header><a href="/questions/tagged/login">login</a>');
  const stackJob = { ...job, targetOrigin: 'https://serverfault.com', recipe: { engine: 'generic' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://serverfault.com/users/123/old-name' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: stackJob })).state, 'authenticated');
    await page.locator('.s-user-card').evaluate(n => { n.href = '/users/456/vpsttt'; });
    assert.equal((await page.evaluate(accountAuthStep, { job: stackJob })).state, 'mismatch');
    await page.locator('.s-user-card').evaluate(n => n.remove());
    assert.equal((await page.evaluate(accountAuthStep, { job: stackJob, action: 'openLogin' })).state, 'unknown');
    assert.equal(page.url(), 'https://serverfault.com/');
  } finally { await page.close(); }
});

test('Differ opens only the account dropdown and verifies its profile without touching the editor', async () => {
  const page = await pageAt('https://differ.blog/new-story', '<style>.dropdown-content{display:none}.dropdown:focus-within .dropdown-content{display:block}</style><div class="dropdown"><div role="button" tabindex="0" class="avatar">Avatar</div><ul class="dropdown-content"><li><a href="/@vpsttt_group">My profile</a></li></ul></div><button id="publish">Publish</button>');
  const differJob = { ...job, targetOrigin: 'https://differ.blog', recipe: { engine: 'generic' }, auth: { ...job.auth, autoLogin: false, expectedUsername: 'vpsttt_group', profileUrl: 'https://differ.blog/@vpsttt_group' } };
  try {
    await page.evaluate(() => { document.querySelector('#publish').onclick = () => { window.published = true; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: differJob })).state, 'accountMenu');
    await page.evaluate(accountAuthStep, { job: differJob, action: 'accountMenu' });
    assert.equal((await page.evaluate(accountAuthStep, { job: differJob })).state, 'authenticated');
    assert.equal(await page.evaluate(() => Boolean(window.published)), false);
  } finally { await page.close(); }
});

test('Quora reads the profile handle from the account menu on an allowed locale without logging in again', async () => {
  const page = await pageAt('https://fr.quora.com/following', '<div aria-haspopup="menu" aria-expanded="false"><div aria-label="Menu du compte">Account</div></div>');
  const quoraJob = { ...job, kind: 'LOGIN_CHECK', targetOrigin: 'https://www.quora.com', recipe: { engine: 'quora' }, auth: { ...job.auth, autoLogin: false, expectedUsername: 'VPSTTT', allowedOrigins: ['https://fr.quora.com'] } };
  try {
    await page.evaluate(() => { const toggle = document.querySelector('[aria-haspopup]'); toggle.onclick = () => { toggle.setAttribute('aria-expanded', 'true'); document.body.insertAdjacentHTML('beforeend', '<div role="menu"><a href="/profile/VPSTTT">Different display name</a></div>'); }; });
    assert.equal((await page.evaluate(accountAuthStep, { job: quoraJob })).state, 'accountMenu');
    await page.evaluate(accountAuthStep, { job: quoraJob, action: 'accountMenu' });
    assert.equal((await page.evaluate(accountAuthStep, { job: quoraJob })).state, 'authenticated');
    await page.locator('[role=menu] a').evaluate(n => { n.href = '/profile/Other-account'; n.textContent = 'VPSTTT'; });
    assert.equal((await page.evaluate(accountAuthStep, { job: quoraJob })).state, 'mismatch');
  } finally { await page.close(); }
});

test('a suspended account is reported as suspended, not as a wrong password, and nothing is submitted', async () => {
  const page = await pageAt('https://discuit.org/login', '<form><label>Username<input autocomplete="username" value="vpsttt"></label><label>Password<input type="password"></label><div class="form-error">@vpsttt is suspended.</div><button type="submit">Login</button></form>');
  try {
    await page.evaluate(() => { window.submits = 0; document.querySelector('form').onsubmit = event => { event.preventDefault(); window.submits++; }; });
    const result = await page.evaluate(accountAuthStep, { job: { ...job, targetOrigin: 'https://discuit.org', recipe: { engine: 'discuit' } }, action: 'password', payload: { username: 'vpsttt', password: 'fixture' } });
    assert.equal(result.state, 'challenge');
    assert.match(result.message, /đình chỉ hoặc khoá \(không phải sai mật khẩu\)/);
    assert.equal(await page.locator('input[type=password]').inputValue(), '');
    assert.equal(await page.evaluate(() => window.submits), 0);
  } finally { await page.close(); }
});

const substackSignIn = `<main><form><input name="email" type="email" autocomplete="email" placeholder="Email">
  <a class="login-option" href="javascript:void(0)" id="use-password">Sign in with password</a>
  <button type="submit">Continue</button></form></main>
  <script>document.getElementById('use-password').addEventListener('click', () => {
    document.querySelector('form').insertAdjacentHTML('afterbegin', '<input type="password" name="password">'); document.getElementById('use-password').remove(); });</script>`;
const substack = auth => ({ ...job, targetOrigin: 'https://substack.com', recipe: { engine: 'substack' }, auth: { ...job.auth, ...auth } });

test('Substack: a password account switches to "Sign in with password" before filling the password', async () => {
  const page = await pageAt('https://substack.com/sign-in', substackSignIn);
  try {
    const scoped = substack({ provider: 'password', expectedUsername: 'alice' });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'usePassword');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped, action: 'usePassword' })).state, 'submitted');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'password');
  } finally { await page.close(); }
});

test('Substack: a Google account gets a clear "no Google button" answer and nothing is typed', async () => {
  const page = await pageAt('https://substack.com/sign-in', substackSignIn);
  try {
    const result = await page.evaluate(accountAuthStep, { job: substack({ provider: 'google', loginUsername: 'writer@gmail.example' }) });
    assert.equal(result.state, 'noGoogle');
    assert.match(result.message, /không có nút đăng nhập bằng Google/);
    assert.equal(await page.locator('input[name=email]').inputValue(), '');
  } finally { await page.close(); }
});

test('a link without href does not stop the login step', async () => {
  const page = await pageAt('https://forum.test/', '<header><a class="menu">Menu</a><a href="/login">Log in</a></header>');
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: { ...job, auth: { ...job.auth, expectedUsername: 'nobody' } } })).state, 'openLogin');
  } finally { await page.close(); }
});

test('the signed-in name matches the configured handle without case, spaces or punctuation, and another name still does not', async () => {
  const page = await pageAt('https://forum.test/', '<nav class="p-navgroup"><a class="p-navgroup-link--user" href="/members/VPSTTT.3403320/"><span class="p-navgroup-linkText">VPSTTT Group</span></a></nav>');
  try {
    const scoped = expectedUsername => ({ ...job, auth: { ...job.auth, expectedUsername, profileUrl: 'https://forum.test/members/vpsttt-group.999/' } });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('vpsttt_group') })).state, 'authenticated');
    await page.locator('.p-navgroup-linkText').evaluate(node => { node.textContent = 'Other Person'; node.parentElement.href = '/members/other.1/'; });
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('vpsttt_group') })).state, 'mismatch');
  } finally { await page.close(); }
});

test('the own profile link matches the saved profile URL whatever its letter case', async () => {
  const page = await pageAt('https://forum.test/', '<nav class="p-navgroup"><a class="p-navgroup-link--user" href="https://forum.test/members/VPSTTT.3403320/"><span class="p-navgroup-linkText">Tên hiển thị khác</span></a></nav>');
  try {
    const scoped = { ...job, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://forum.test/members/vpsttt.3403320' } };
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('Hugging Face reads the signed-in user from its session endpoint', async () => {
  const page = await pageAt('https://huggingface.co/', '<header><button class="avatar"></button></header><main>Welcome to Hugging Face</main>');
  const scoped = { ...job, targetOrigin: 'https://huggingface.co', recipe: { engine: 'generic' }, auth: { ...job.auth, expectedUsername: 'VPSTTT', profileUrl: 'https://huggingface.co/VPSTTT' } };
  try {
    await page.route('**/api/whoami-v2', route => route.fulfill({ json: { name: 'VPSTTT', type: 'user' } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    await page.route('**/api/whoami-v2', route => route.fulfill({ json: { name: 'someone-else' } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'mismatch');
  } finally { await page.close(); }
});

test('Vanilla reads the signed-in user from the gdn.meta script of the page (guests have userID 0)', async () => {
  const meta = user => `<script>gdn=window.gdn||{};gdn.meta={"siteTitle":"Linux Foundation - Forums","currentUser":${JSON.stringify(user).replace(/\//g, '\\/')},"inputFormat":"markdown"};</script>`;
  const scoped = (expectedUsername, profileUrl) => ({ ...job, targetOrigin: 'https://forum.linuxfoundation.org', recipe: { engine: 'vanilla' }, auth: { ...job.auth, provider: 'google', expectedUsername, profileUrl } });
  const signedIn = meta({ userID: 211511, name: 'Vpsttt', url: 'https://forum.linuxfoundation.org/profile/Vpsttt', dateLastActive: { date: '2026-11-06' } });
  let page = await pageAt('https://forum.linuxfoundation.org/', `${signedIn}<main>Categories</main>`);
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('Vpsttt', 'https://forum.linuxfoundation.org/profile/211511/Vpsttt') })).state, 'authenticated');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('other_member', 'https://forum.linuxfoundation.org/profile/42/other_member') })).state, 'mismatch');
  } finally { await page.close(); }
  page = await pageAt('https://forum.linuxfoundation.org/', `${meta({ userID: 0, name: 'guest', url: 'https://forum.linuxfoundation.org/profile/guest' })}<main>Categories</main>`);
  try {
    assert.notEqual((await page.evaluate(accountAuthStep, { job: scoped('Vpsttt', 'https://forum.linuxfoundation.org/profile/211511/Vpsttt') })).state, 'authenticated');
  } finally { await page.close(); }
});

test('Flarum reads the session user from its boot payload, Zendesk from its users/me endpoint', async () => {
  const payload = JSON.stringify({ resources: [{ type: 'users', id: '7', attributes: { username: 'vpsttt', displayName: 'VPSTTT Team' } }], session: { userId: 7, csrfToken: 'x' } });
  let page = await pageAt('https://www.aapanel.com/forum/t/general', `<script id="flarum-json-payload" type="application/json">${payload}</script><main>Start a Discussion</main>`);
  const flarum = auth => ({ ...job, targetOrigin: 'https://www.aapanel.com', recipe: { engine: 'flarum' }, auth: { ...job.auth, ...auth } });
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: flarum({ expectedUsername: 'vpsttt' }) })).state, 'authenticated');
    assert.equal((await page.evaluate(accountAuthStep, { job: flarum({ expectedUsername: 'someone-else' }) })).state, 'mismatch');
  } finally { await page.close(); }
  page = await pageAt('https://support.cpanel.net/hc/en-us/community/posts/new', '<main>New post</main>');
  const zendesk = { ...job, targetOrigin: 'https://support.cpanel.net', recipe: { engine: 'zendesk' }, auth: { ...job.auth, expectedUsername: 'VPSTTT' } };
  try {
    await page.route('**/api/v2/users/me.json', route => route.fulfill({ json: { user: { id: 42, name: 'VPSTTT' } } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: zendesk })).state, 'authenticated');
    // An anonymous visitor (id null) proves nothing.
    await page.route('**/api/v2/users/me.json', route => route.fulfill({ json: { user: { id: null, name: 'Anonymous user' } } }));
    assert.notEqual((await page.evaluate(accountAuthStep, { job: zendesk })).state, 'authenticated');
  } finally { await page.close(); }
});

test('MeWe confirms the account from the name on the own profile card of /myworld', async () => {
  const card = '<aside class="profile-card"><h2>VPSTTT Group</h2><div class="counters"><span>0 Followers</span><span>6 Following</span></div><span>0 Posts</span><p>Member since August 2026</p></aside>';
  const feed = '<main class="c-mw-posts-feed"><div class="c-mw-post"><b>VPSTTT Group</b> 3 Followers 1 Following</div></main>';
  const page = await pageAt('https://mewe.com/myworld', `${card}<nav><span>Following</span><span>Explore</span></nav>${feed}`);
  const scoped = auth => ({ ...job, targetOrigin: 'https://mewe.com', recipe: { engine: 'mewe' }, auth: { ...job.auth, provider: 'google', profileUrl: 'https://mewe.com/vpsttt_group/posts', ...auth } });
  try {
    await page.route('**/api/v2/me/info', route => route.fulfill({ status: 401, json: {} }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped({ expectedUsername: 'vpsttt_group' }) })).state, 'authenticated');
    // Another account's card proves nothing (and a post in the feed never counts).
    await page.evaluate(() => { document.querySelector('.profile-card h2').textContent = 'VPSTTT'; });
    assert.notEqual((await page.evaluate(accountAuthStep, { job: scoped({ expectedUsername: 'vpsttt_group' }) })).state, 'authenticated');
  } finally { await page.close(); }
});

test('MeWe confirms the account from its own API or the own profile link, never from a feed post', async () => {
  const feed = '<main class="c-mw-posts-feed"><div class="c-mw-post"><a href="/vpsttt_group">VPSTTT Group</a></div></main>';
  const page = await pageAt('https://mewe.com/myworld', `<div class="c-mw-postbox-placeholder">How is your day going?</div>${feed}`);
  const scoped = { ...job, targetOrigin: 'https://mewe.com', recipe: { engine: 'mewe' }, auth: { ...job.auth, provider: 'google', expectedUsername: 'vpsttt_group', profileUrl: 'https://mewe.com/vpsttt_group/posts' } };
  try {
    await page.route('**/api/v2/me/info', route => route.fulfill({ json: { user: { id: '6a1f', firstName: 'VPSTTT Group', publicLinkId: 'vpsttt_group' } } }));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    // The API refuses: a link to someone's profile inside the feed proves nothing...
    await page.route('**/api/v2/me/info', route => route.fulfill({ status: 401, json: {} }));
    assert.notEqual((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    // ...but the own profile link in the header does.
    await page.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<header><a href="/vpsttt_group"><img alt="" style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a></header>'));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('an element an AI hint pointed at is read and compared by the extension itself', async () => {
  const page = await pageAt('https://social.test/home', '<header><a class="me" href="/u/vpsttt"><img alt="VPSTTT" style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a>'
    + '<button class="acct" aria-label="Account" style="width:20px;height:20px"></button></header><main>Feed</main>');
  const scoped = (expectedUsername, aiIdentitySelector) => ({ ...job, targetOrigin: 'https://social.test', recipe: { engine: 'generic' }, aiIdentitySelector,
    auth: { ...job.auth, provider: 'google', expectedUsername, profileUrl: '' } });
  try {
    assert.deepEqual(await page.evaluate(accountAuthStep, { job: scoped('vpsttt', 'header a.me') }),
      { state: 'authenticated', url: 'https://social.test/home', detectedUsername: 'VPSTTT', aiIdentity: true });
    // The element is the own-profile link of someone else: that account is named.
    assert.deepEqual(await page.evaluate(accountAuthStep, { job: scoped('vpsttt_group', 'header a.me') }), { state: 'mismatch', url: 'https://social.test/home', detectedUsername: 'vpsttt' });
    // A generic label proves nothing either way.
    assert.ok(!['authenticated', 'mismatch'].includes((await page.evaluate(accountAuthStep, { job: scoped('vpsttt', 'header button.acct') })).state));
  } finally { await page.close(); }
});

test('WordPress reads the signed-in user from the wp-admin toolbar, even hidden by the fullscreen editor', async () => {
  const page = await pageAt('https://blog.vpsttt.test/wp-admin/post-new.php', '<div id="wpadminbar" style="display:none"><ul><li id="wp-admin-bar-user-info"><span class="display-name">VPSTTT Team</span><span class="username">vpsttt</span></li></ul></div><div class="block-editor">Editor</div>');
  const scoped = expectedUsername => ({ ...job, targetOrigin: 'https://blog.vpsttt.test', recipe: { engine: 'wordpress' }, auth: { ...job.auth, expectedUsername, profileUrl: '' } });
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('vpsttt') })).state, 'authenticated');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('VPSTTT Team') })).state, 'authenticated');
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped('editor2') })).state, 'mismatch');
  } finally { await page.close(); }
});

test('a site without a known marker is identified by its own profile link in the navigation', async () => {
  const page = await pageAt('https://daily.dev/', '<aside><a href="/vpsttt"><img alt="" style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a></aside><main><a href="/someone">someone</a></main>');
  const scoped = { ...job, targetOrigin: 'https://daily.dev', recipe: { engine: 'generic' }, auth: { ...job.auth, provider: 'google', expectedUsername: 'vpsttt', profileUrl: 'https://daily.dev/vpsttt' } };
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
  } finally { await page.close(); }
});

test('on the configured profile page only owner controls count as the signed-in account', async () => {
  const owner = await pageAt('https://www.tumblr.com/vpsttt', '<main><h1>vpsttt</h1><button>Modifier l\'apparence</button></main>');
  const visitor = await pageAt('https://www.tumblr.com/vpsttt', '<main><h1>vpsttt</h1><button>Suivre</button></main>');
  const scoped = { ...job, targetOrigin: 'https://www.tumblr.com', recipe: { engine: 'tumblr' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://www.tumblr.com/vpsttt' } };
  try {
    assert.equal((await owner.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    assert.equal((await visitor.evaluate(accountAuthStep, { job: scoped })).state, 'unknown');
  } finally { await owner.close(); await visitor.close(); }
});

test('on the profile page its own tabs never prove the account, and a profile URL that does not name the account proves nothing', async () => {
  // daily.dev/vpsttt seen while Chrome is signed in as someone else: tabs link back to the page, the visitor sees Follow.
  const visitor = await pageAt('https://daily.dev/vpsttt', '<aside><a href="/someone-else">Profile</a></aside><main><nav><a href="/vpsttt">Posts</a><a href="/vpsttt/replies">Replies</a></nav><button>Follow</button></main>');
  const daily = { ...job, targetOrigin: 'https://daily.dev', recipe: { engine: 'dailydev' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://daily.dev/vpsttt' } };
  // Product Hunt configured with the composer as "profile": its sidebar link is shown to every account.
  const composer = await pageAt('https://www.producthunt.com/p/new', '<aside><a href="/p/new">Start new thread</a></aside><main><input name="title"></main>');
  const hunt = { ...job, targetOrigin: 'https://www.producthunt.com', recipe: { engine: 'producthunt' }, auth: { ...job.auth, expectedUsername: 'vpsttt_1', profileUrl: 'https://www.producthunt.com/p/new' } };
  // Elsewhere, the signed-in user's own profile link in the navigation still proves the account.
  const feed = await pageAt('https://daily.dev/squads/create', '<aside><a href="/vpsttt">Profile</a></aside><main><form id="smart_composer"></form></main>');
  try {
    assert.equal((await visitor.evaluate(accountAuthStep, { job: daily })).state, 'unknown');
    assert.equal((await composer.evaluate(accountAuthStep, { job: hunt })).state, 'unknown');
    assert.equal((await feed.evaluate(accountAuthStep, { job: daily })).state, 'authenticated');
  } finally { await visitor.close(); await composer.close(); await feed.close(); }
});

test('Mastodon 5 reads the signed-in account from its boot data, and its content-warning field is not a login field', async () => {
  const compose = '<form class="compose-form"><input type="text" placeholder="Thêm cảnh báo nội dung..."><textarea placeholder="Bạn muốn nói gì?"></textarea><button>Đăng</button></form>';
  const state = me => `<script id="initial-state" type="application/json">${JSON.stringify({ meta: { me: '7', domain: 'mastodon.social', version: '5.0.0' }, accounts: { 7: { id: '7', username: me, acct: me } } })}</script>`;
  const mastodon = { ...job, targetOrigin: 'https://mastodon.social', openUrl: 'https://mastodon.social/publish', recipe: { engine: 'mastodon' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://mastodon.social/@vpsttt' } };
  const own = await pageAt('https://mastodon.social/publish', `${state('vpsttt')}${compose}`);
  const other = await pageAt('https://mastodon.social/publish', `${state('someone')}${compose}`);
  const unread = await pageAt('https://mastodon.social/publish', compose);
  try {
    assert.equal((await own.evaluate(accountAuthStep, { job: mastodon })).state, 'authenticated');
    assert.deepEqual(await other.evaluate(accountAuthStep, { job: mastodon }).then(result => [result.state, result.detectedUsername]), ['mismatch', 'someone']);
    // Without boot data, the compose form is still not taken for a sign-in form.
    assert.notEqual((await unread.evaluate(accountAuthStep, { job: mastodon })).state, 'identifier');
  } finally { await own.close(); await other.close(); await unread.close(); }
});

test('Tumblr reads the blog the post form posts to, or the own blogs in the open Account menu', async () => {
  const scoped = { ...job, targetOrigin: 'https://www.tumblr.com', openUrl: 'https://www.tumblr.com/new/text', recipe: { engine: 'tumblr' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://www.tumblr.com/vpsttt' } };
  // The blog picker renders a moment after the page.
  const composer = blog => `<script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<div id="glass-container" role="dialog"><button aria-label="Select a blog. Current selection is ${blog}">${blog}</button><div data-testid="gutenberg-editor" role="textbox"></div></div>'), 500)</script>`;
  const own = await pageAt('https://www.tumblr.com/new/text', composer('vpsttt'));
  const other = await pageAt('https://www.tumblr.com/new/text', composer('someone'));
  // Recommendations and posts link to other blogs; the account's blogs show once Account is open.
  const dashboard = await pageAt('https://www.tumblr.com/dashboard', '<nav><ul><li><button id="account_button" aria-expanded="false">Account</button><ul hidden><li><a href="/blog/vpsttt-art">vpsttt-art</a></li><li><a href="/blog/vpsttt">vpsttt</a></li><li><a href="/blog/vpsttt/drafts">Drafts</a></li></ul></li></ul></nav>'
    + '<aside><a href="/blog/someone">someone</a></aside><article><a href="/blog/view/someone/1">post</a></article>');
  try {
    assert.equal((await own.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    assert.deepEqual(await other.evaluate(accountAuthStep, { job: scoped }).then(result => [result.state, result.detectedUsername]), ['mismatch', 'someone']);
    await dashboard.evaluate(() => { const menu = document.querySelector('#account_button'); menu.onclick = () => { menu.setAttribute('aria-expanded', 'true'); menu.nextElementSibling.hidden = false; }; });
    assert.equal((await dashboard.evaluate(accountAuthStep, { job: scoped })).state, 'accountMenu');
    await dashboard.evaluate(accountAuthStep, { job: scoped, action: 'accountMenu' });
    assert.equal((await dashboard.evaluate(accountAuthStep, { job: scoped })).state, 'authenticated');
    // Signed in as another account (one blog): a mismatch, never this account.
    await dashboard.evaluate(() => document.querySelectorAll('nav a').forEach(link => link.setAttribute('href', link.getAttribute('href').replace(/vpsttt(?:-art)?/, 'someone'))));
    assert.deepEqual(await dashboard.evaluate(accountAuthStep, { job: scoped }).then(result => [result.state, result.detectedUsername]), ['mismatch', 'someone']);
  } finally { await own.close(); await other.close(); await dashboard.close(); }
});

test('a signed-in dashboard search box is not mistaken for a login field (Tumblr in French)', async () => {
  const page = await pageAt('https://www.tumblr.com/dashboard', '<header><form role="search"><input type="text" placeholder="Chercher sur Tumblr"></form></header><nav role="navigation"><button aria-expanded="false">Compte</button></nav><main>Pour vous</main>');
  const scoped = { ...job, targetOrigin: 'https://www.tumblr.com', recipe: { engine: 'tumblr' }, auth: { ...job.auth, expectedUsername: 'vpsttt', profileUrl: 'https://www.tumblr.com/vpsttt' } };
  try {
    // Unknown (not "identifier"): the worker then opens the profile page, where owner controls prove the account.
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'unknown');
    await page.locator('form').evaluate(form => form.removeAttribute('role'));
    assert.equal((await page.evaluate(accountAuthStep, { job: scoped })).state, 'unknown');
  } finally { await page.close(); }
});

test('a XenForo ban page is reported as a ban before comparing the signed-in name', async () => {
  const page = await pageAt('https://voz.vn/login', '<div class="p-navgroup-link--user"><span class="p-navgroup-linkText">Vpsttt</span></div>'
    + '<div class="blockMessage">Your account is currently awaiting confirmation. Confirmation was sent to someone@example.test.</div>'
    + '<h1>Oops! We ran into some problems.</h1><div class="blockMessage">You have been banned for the following reason: Spam. Please contact the administrator if this was done in error..</div>');
  try {
    const result = await page.evaluate(accountAuthStep, { job: { ...job, targetOrigin: 'https://voz.vn', auth: { ...job.auth, expectedUsername: 'register' } } });
    assert.equal(result.state, 'challenge');
    assert.match(result.message, /đình chỉ hoặc khoá/);
  } finally { await page.close(); }
});

test('an unconfirmed XenForo account is asked to open the confirmation email', async () => {
  const page = await pageAt('https://forum.test/', '<div class="p-navgroup-link--user"><span class="p-navgroup-linkText">alice</span></div><div class="blockMessage">Your account is currently awaiting confirmation. Confirmation was sent to alice@example.test.</div>');
  try {
    const result = await page.evaluate(accountAuthStep, { job });
    assert.equal(result.state, 'challenge');
    assert.match(result.message, /chờ xác nhận email/);
  } finally { await page.close(); }
});

test('Bluesky identifies the signed-in account from its own session storage, never returning tokens', async () => {
  const page = await pageAt('https://bsky.app/', '<nav><a href="/profile/someone.bsky.social">someone</a></nav>');
  const scoped = { ...job, targetOrigin: 'https://bsky.app', recipe: { engine: 'bluesky' },
    auth: { ...job.auth, expectedUsername: 'old-handle.bsky.social', profileUrl: 'https://bsky.app/profile/old-handle.bsky.social', loginUsername: 'owner@example.test', allowIdentityByEmail: true } };
  const store = (handle, email) => page.evaluate(([h, e]) => localStorage.setItem('BSKY_STORAGE', JSON.stringify({ session: {
    accounts: [{ did: 'did:plc:abc', handle: h, email: e, accessJwt: 'secret-access-jwt', refreshJwt: 'secret-refresh-jwt' }],
    currentAccount: { did: 'did:plc:abc', accessJwt: 'secret-access-jwt' } } })), [handle, email]);
  try {
    await store('new-handle.bsky.social', 'owner@example.test');
    const own = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(own.state, 'authenticated', 'the configured login email proves the account even after a handle change');
    assert.equal(own.detectedUsername, 'new-handle.bsky.social');
    assert.ok(!JSON.stringify(own).includes('secret'));
    await store('stranger.bsky.social', 'stranger@example.test');
    const other = await page.evaluate(accountAuthStep, { job: scoped });
    assert.equal(other.state, 'mismatch');
    assert.equal(other.detectedUsername, 'stranger.bsky.social');
  } finally { await page.close(); }
});

test('a Cloudflare "Just a moment" page waits for the check; a CAPTCHA in the form still needs a person', async () => {
  const page = await pageAt('https://forum.test/login', '<title>Just a moment...</title><div id="challenge-stage"></div>');
  try {
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'cloudflare');
    await page.setContent('<form><input name="login"><input type="password"><iframe src="https://www.google.com/recaptcha/api2/anchor" style="width:300px;height:80px"></iframe></form>');
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'challenge');
  } finally { await page.close(); }
});


// A Discourse /signup page was once filled with the account's credentials.
const discourseSignup = '<div class="d-modal"><form id="signup"><input type="email" id="new-account-email" name="email" placeholder="Email">'
  + '<input id="new-account-username" name="username" placeholder="Username"><input id="new-account-name" name="name" placeholder="Name">'
  + '<input type="password" id="new-account-password" name="password" placeholder="Password"><button type="submit">Sign Up</button></form><a href="/login">Log In</a></div>';
for (const [label, url, html] of [
  ['a Discourse /signup page', 'https://forum.test/signup', discourseSignup],
  ['a sign-up form with email, username and password on another path', 'https://forum.test/', discourseSignup],
  ['a registration form with a confirm-password field', 'https://forum.test/account', '<form><input name="login" placeholder="Username"><input type="password" name="password"><input type="password" name="password_confirm" placeholder="Confirm password"><button type="submit">Create</button></form>'],
  ['a registration path that only asks for an email first', 'https://forum.test/register/', '<form><input type="email" name="email"><button type="submit">Continue</button></form>'],
]) test(`${label} is never filled or submitted; it is reported as not signed in`, async () => {
  const page = await pageAt(url, html);
  try {
    await page.evaluate(() => { window.submits = 0; for (const form of document.querySelectorAll('form')) form.onsubmit = event => { event.preventDefault(); window.submits++; }; });
    const probe = await page.evaluate(accountAuthStep, { job });
    assert.equal(probe.state, 'challenge');
    assert.match(probe.message, /trang đăng ký tài khoản mới/);
    // Even a step already started for this page fills nothing.
    for (const action of ['identifier', 'password']) {
      const applied = await page.evaluate(accountAuthStep, { job, action, expectedPageUrl: page.url(), payload: { username: 'alice@example.test', password: 'fixture-password' } }); // vpsttt-secretscan: ignore (test fixture, not a real password)
      assert.equal(applied.state, 'challenge');
    }
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('input')].map(input => input.value).filter(Boolean)), []);
    assert.equal(await page.evaluate(() => window.submits), 0);
  } finally { await page.close(); }
});

test('an ordinary login form (email or username + one password) is still filled', async () => {
  const page = await pageAt('https://forum.test/login', '<form><input name="login" placeholder="Email or username"><input type="password" name="password"><button type="submit">Log in</button></form>');
  try {
    await page.evaluate(() => { window.submits = 0; document.querySelector('form').onsubmit = event => { event.preventDefault(); window.submits++; }; });
    assert.equal((await page.evaluate(accountAuthStep, { job })).state, 'password');
    const applied = await page.evaluate(accountAuthStep, { job, action: 'password', expectedPageUrl: page.url(), payload: { username: 'alice@example.test', password: 'fixture-password' } }); // vpsttt-secretscan: ignore (test fixture, not a real password)
    assert.equal(applied.state, 'submitted');
    assert.equal(await page.evaluate(() => window.submits), 1);
  } finally { await page.close(); }
});
