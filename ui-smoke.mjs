import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

// Runs only against the disposable local test container. GitHub responses below
// are synthetic fixtures; no real account or access token is used.
const base = process.env.PULSE_BASE_URL || 'http://127.0.0.1:18080';
const origin = new URL(base).origin;
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname),
  'UI tests must target a local test container');
const out = 'artifacts';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const results = [];
const screenshots = [];
const errors = [];
const unexpected = [];
const secret = 'synthetic-browser-token-for-local-test-only';
const password = 'synthetic-vault-password-2027';
const repo = 'fixture/observatory';
let apiCount = 0;
const sha = n => String(n).repeat(40);
const node = (n, parents, message) => ({
  sha: sha(n), parents: parents.map(n => ({ sha: sha(n) })),
  commit: { message, author: { name: 'Synthetic test contributor', date: new Date().toISOString() },
    committer: { date: new Date().toISOString() } }
});
const commits = [
  node(5, [4, 3], 'Merge synthetic camera and display work'),
  node(4, [2], '<img src=x onerror=alert(1)> rendered as plain text'),
  node(3, [2], 'Synthetic display update'),
  node(2, [1], 'Synthetic shared base'),
  node(1, [], 'Synthetic root')
];
async function fixtureContext(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, ...options });
  const api = { repositoryStatus: 200, branchesStatus: 200, beforeRepository: null, afterRepository: null };
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) {
      assert.equal(request.headers().authorization, undefined, 'token must never go to the web server');
      return route.continue();
    }
    if (url.origin !== 'https://api.github.com') {
      unexpected.push(url.origin);
      return route.abort();
    }
    const headers = {
      'content-type': 'application/json',
      'access-control-allow-origin': origin,
      'access-control-allow-headers': '*',
      'access-control-expose-headers': 'etag,link,x-ratelimit-remaining,x-ratelimit-limit,x-ratelimit-reset',
      'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4900',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600)
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    assert.equal(request.method(), 'GET', 'monitor must be read only');
    assert.equal(request.headers().authorization, `Bearer ${secret}`);
    apiCount++;
    let data;
    let status = 200;
    if (url.pathname === `/repos/${repo}`) {
      if (api.beforeRepository) await api.beforeRepository();
      status = api.repositoryStatus;
      data = { full_name: repo, default_branch: 'main', private: true };
    } else if (url.pathname === `/repos/${repo}/branches`) {
      status = api.branchesStatus;
      data = [{ name: 'main', commit: { sha: sha(5) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } },
        { name: 'model-b/disp', commit: { sha: sha(3) } }];
    } else if (url.pathname === `/repos/${repo}/commits`) {
      data = commits;
    } else if (url.pathname.startsWith(`/repos/${repo}/commits/`)) {
      data = commits.find(n => url.pathname.endsWith(n.sha));
    }
    if (!data) return route.fulfill({ status: 404, headers, body: '{"message":"Fixture not found"}' });
    try {
      await route.fulfill({ status, headers, body: JSON.stringify(status === 200 ? data : { message: 'Not Found' }) });
    } finally {
      if (url.pathname === `/repos/${repo}`) api.afterRepository?.();
    }
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => {
    if (message.type() === 'error' && /Content Security Policy|Refused to (?:load|execute|apply)/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  page.on('dialog', dialog => dialog.accept());
  return { context, page, api };
}
async function check(name, action) {
  const started = Date.now();
  await action();
  results.push({ name, status: 'passed', duration_ms: Date.now() - started });
  console.log(`PASS ${name}`);
}

async function capture(page, filename, description) {
  // Fast-forward finite entry transitions before capture. Playwright temporarily
  // cancels infinite decorative animations, then resumes them after the image.
  // This prevents screenshots of half-transparent panels without changing the UI
  // or disabling the live-demo behavior that the next assertion exercises.
  await page.screenshot({
    path: `${out}/${filename}`, fullPage: true,
    animations: 'disabled', caret: 'hide', scale: 'css'
  });
  screenshots.push({ file: filename, description, data: 'Synthetic only; no real credentials' });
}

let page;
try {
  ({ page } = await fixtureContext());
  await page.goto(base, { waitUntil: 'networkidle' });
  await check('Initial screen loads under container CSP with no external assets', async () => {
    await page.locator('#demo').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#connection').isVisible(), true);
    assert.equal(apiCount, 0);
    assert.deepEqual(unexpected, []);
    await capture(page, 'initial-screen.png', 'Disconnected desktop welcome screen');
  });
  await check('Synthetic demo renders a parent-linked graph and node details', async () => {
    await page.locator('#demo').click();
    await page.waitForFunction(() => document.querySelectorAll('.commitrow').length > 10);
    assert.match(await page.locator('#subtitle').innerText(), /模拟|演示/);
    assert.ok(await page.locator('.graphsvg path').count() > 10);
    await page.locator('.commitrow').first().click();
    assert.ok((await page.locator('#detail').innerText()).length > 50);
    await capture(page, 'desktop-demo.png', 'Desktop overview with synthetic parallel workstreams');
    const mergeSha = await page.locator('.graph-node.is-merge').first().getAttribute('data-sha');
    assert.match(mergeSha || '', /^[a-f0-9]{40,64}$/i);
    await page.locator(`.commitrow[data-sha="${mergeSha}"]`).click();
    assert.match(await page.locator('#detail .eyebrow').innerText(), /MERGE/);
    await capture(page, 'merge-detail.png', 'Selected synthetic merge with its parent commits');
    assert.equal(apiCount, 0);
  });
  await check('Live demo advances and pause stops further updates', async () => {
    const count = await page.locator('#commits').innerText();
    await page.waitForFunction(previous => document.getElementById('commits').textContent !== previous,
      count, { timeout: 20000 });
    const pause = page.locator('#pause');
    if (await pause.count()) {
      await pause.click();
      const paused = await page.locator('#commits').innerText();
      await page.waitForTimeout(7000);
      assert.equal(await page.locator('#commits').innerText(), paused);
      await pause.click();
    }
  });
  await check('Branch search handles zero matches and recovers', async () => {
    await page.locator('#branchSearch').fill('certainly-no-such-branch-2027');
    assert.equal(await page.locator('#groups .branch').count(), 0);
    await page.locator('#branchSearch').fill('cam');
    assert.ok(await page.locator('#groups .branch').count() > 0);
    await page.locator('#groups .branch').first().click();
    assert.ok(await page.locator('.commitrow').count() > 0);
    await page.locator('#all').click();
    await page.locator('#branchSearch').fill('');
  });
  await check('Browser vault encrypts credentials; server never receives the token', async () => {
    await page.locator('#settings').click();
    await page.locator('#authDialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#repo').inputValue(), '');
    assert.equal(await page.locator('#token').inputValue(), '');
    assert.equal(await page.locator('#password').inputValue(), '');
    await capture(page, 'vault-settings.png', 'Browser-local vault settings with every input empty');
    await page.locator('#repo').fill(repo);
    await page.locator('#token').fill(secret);
    await page.locator('#password').fill(password);
    await page.locator('#remember').check();
    await page.locator('#authForm button[type=submit]').click();
    await page.locator('#authDialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('commits').textContent === '5');
    const vault = await page.evaluate(() => localStorage.getItem('git-pulse-vault-v1'));
    assert.ok(vault);
    assert.equal(vault.includes(secret), false);
    assert.equal(vault.includes(password), false);
    assert.ok(JSON.parse(vault).cipher);
    assert.ok(apiCount > 0);
    assert.equal(await page.locator('#token').inputValue(), '');
  });
  await check('Remote commit text is escaped and cannot inject markup', async () => {
    await page.locator('.commitrow').filter({ hasText: '<img src=x' }).click();
    assert.match(await page.locator('#detail').innerText(), /<img src=x/);
    assert.equal(await page.locator('img[src="x"]').count(), 0);
  });
  await check('Lock clears visible private data; wrong password cannot unlock', async () => {
    await page.locator('#lock').click();
    assert.equal(await page.locator('.commitrow').count(), 0);
    assert.equal(await page.locator('#commits').innerText(), '—');
    await page.locator('#settings').click();
    await page.locator('#password').fill('wrong-password-for-test');
    const before = apiCount;
    await page.locator('#unlock').click();
    await page.waitForFunction(() => document.getElementById('authError').textContent.length > 0);
    assert.equal(apiCount, before);
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await page.locator('#authDialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('commits').textContent === '5');
  });
  await check('Deleting the local vault clears the connected session', async () => {
    await page.locator('#settings').click();
    await page.locator('#forget').click();
    assert.equal(await page.evaluate(() => localStorage.getItem('git-pulse-vault-v1')), null);
    assert.equal(await page.locator('.commitrow').count(), 0);
  });
  await check('Connection 404s explain access, retain retry fields, and preserve an existing vault', async () => {
    const retry = await fixtureContext();
    try {
      await retry.page.goto(base, { waitUntil: 'networkidle' });
      await retry.page.locator('#settings').click();
      await retry.page.locator('#repo').fill(repo);
      await retry.page.locator('#token').fill(secret);
      await retry.page.locator('#password').fill(password);
      await retry.page.locator('#remember').check();
      const submit = retry.page.locator('#authForm button[type=submit]');
      retry.api.repositoryStatus = 404;
      await submit.click();
      await retry.page.waitForFunction(() => document.getElementById('authError').textContent.includes('Public repositories'));
      assert.equal(await retry.page.locator('#token').inputValue(), secret);
      assert.equal(await retry.page.locator('#password').inputValue(), password);
      assert.equal(await retry.page.evaluate(() => localStorage.getItem('git-pulse-vault-v1')), null);
      assert.equal(await retry.page.locator('.commitrow').count(), 0);

      // The same input can retry after repository access is fixed; a separate
      // Contents failure must identify the branch-reading stage.
      retry.api.repositoryStatus = 200;
      retry.api.branchesStatus = 404;
      await submit.click();
      await retry.page.waitForFunction(() => document.getElementById('authError').textContent.includes('无法读取分支'));
      assert.match(await retry.page.locator('#authError').innerText(), /Contents: Read-only/);
      assert.equal(await retry.page.locator('#token').inputValue(), secret);
      assert.equal(await retry.page.locator('#password').inputValue(), password);
      assert.equal(await retry.page.evaluate(() => localStorage.getItem('git-pulse-vault-v1')), null);

      retry.api.branchesStatus = 200;
      await submit.click();
      await retry.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await retry.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      assert.equal(await retry.page.locator('#token').inputValue(), '');
      assert.equal(await retry.page.locator('#password').inputValue(), '');
      const savedVault = await retry.page.evaluate(() => localStorage.getItem('git-pulse-vault-v1'));
      assert.ok(savedVault && !savedVault.includes(secret) && !savedVault.includes(password));

      // A failed replacement must neither overwrite a working vault nor keep
      // the previous private graph visible after the attempted switch.
      await retry.page.locator('#settings').click();
      await retry.page.locator('#token').fill(secret);
      await retry.page.locator('#password').fill('different-synthetic-vault-password');
      retry.api.repositoryStatus = 404;
      await submit.click();
      await retry.page.waitForFunction(() => document.getElementById('authError').textContent.includes('Public repositories'));
      assert.equal(await retry.page.evaluate(() => localStorage.getItem('git-pulse-vault-v1')), savedVault);
      assert.equal(await retry.page.locator('.commitrow').count(), 0);
      await retry.page.locator('#closeAuth').click();
      await retry.page.waitForFunction(() => document.getElementById('token').value === '' && document.getElementById('password').value === '');
      await retry.page.locator('#settings').click();
      assert.equal(await retry.page.locator('#token').inputValue(), '');
      assert.equal(await retry.page.locator('#password').inputValue(), '');
      retry.api.repositoryStatus = 200;
      await retry.page.locator('#password').fill(password);
      await retry.page.locator('#unlock').click();
      await retry.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await retry.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
    } finally {
      await retry.context.close();
    }
  });
  await check('Closing a pending connection prevents late credentials, data, or vault restoration', async () => {
    const pending = await fixtureContext();
    let release;
    let finished;
    const responseGate = new Promise(resolve => { release = resolve; });
    const responseFinished = new Promise(resolve => { finished = resolve; });
    pending.api.beforeRepository = () => responseGate;
    pending.api.afterRepository = finished;
    try {
      await pending.page.goto(base, { waitUntil: 'networkidle' });
      await pending.page.locator('#settings').click();
      await pending.page.locator('#repo').fill(repo);
      await pending.page.locator('#token').fill(secret);
      await pending.page.locator('#password').fill(password);
      const requested = pending.page.waitForRequest(request => request.method() === 'GET' && new URL(request.url()).pathname === `/repos/${repo}`);
      await pending.page.locator('#authForm button[type=submit]').click();
      await requested;
      await pending.page.locator('#closeAuth').click();
      await pending.page.waitForFunction(() => !document.getElementById('authDialog').open && document.getElementById('token').value === '' && document.getElementById('password').value === '');
      release();
      let timer;
      try {
        await Promise.race([responseFinished, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Late fixture response did not settle')), 10000);
        })]);
      } finally { clearTimeout(timer); }
      assert.equal(await pending.page.locator('#token').inputValue(), '');
      assert.equal(await pending.page.locator('#password').inputValue(), '');
      assert.equal(await pending.page.locator('#authError').innerText(), '');
      assert.equal(await pending.page.locator('.commitrow').count(), 0);
      assert.equal(await pending.page.evaluate(() => localStorage.getItem('git-pulse-vault-v1')), null);
      await pending.page.locator('#settings').click();
      assert.equal(await pending.page.locator('#token').inputValue(), '');
      assert.equal(await pending.page.locator('#password').inputValue(), '');
    } finally {
      release();
      await pending.context.close();
    }
  });
  await check('Mobile and reduced-motion layouts remain usable', async () => {
    const small = await fixtureContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await small.page.goto(base, { waitUntil: 'networkidle' });
    await small.page.locator('#demo').click();
    await small.page.waitForFunction(() => document.querySelectorAll('.commitrow').length > 10);
    const sizes = await small.page.evaluate(() => ({
      viewport: innerWidth, width: document.documentElement.scrollWidth,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
    }));
    assert.equal(sizes.reduced, true);
    assert.ok(sizes.width <= sizes.viewport + 1, `page horizontally overflows: ${JSON.stringify(sizes)}`);
    assert.equal(await small.page.locator('#lock').isVisible(), true,
      'mobile users must retain a lock action without deleting saved credentials');
    await capture(small.page, 'mobile-demo.png', 'Mobile synthetic demo with reduced-motion enabled');
    await small.context.close();
  });
  assert.deepEqual(errors, [], 'uncaught browser errors');
  assert.deepEqual(unexpected, [], 'unexpected external requests');
} catch (error) {
  results.push({ name: 'UI smoke failure', status: 'failed', error: error.message });
  console.error(error);
  if (page) await page.screenshot({ path: `${out}/failure.png`, fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(`${out}/ui-report.json`, JSON.stringify({
    results, screenshots, browser_errors: errors, unexpected_origins: unexpected, api_fixture_requests: apiCount,
    test_data: 'Synthetic only; no real repository or credential',
    tested_at: new Date().toISOString()
  }, null, 2));
  await browser.close();
}
