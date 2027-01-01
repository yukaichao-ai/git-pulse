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
  const api = { repositoryStatus: 200, branchesStatus: 200, beforeRepository: null, afterRepository: null,
    branches: null, commits: null, requests: [], repositories: new Set([repo]) };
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
    api.requests.push({ pathname: url.pathname, hasAuthorization: Boolean(request.headers().authorization) });
    assert.equal(request.headers().authorization, `Bearer ${secret}`);
    apiCount++;
    const requestedRepo = url.pathname.split('/').slice(2, 4).join('/');
    if (!api.repositories.has(requestedRepo)) return route.fulfill({ status: 404, headers, body: '{"message":"Fixture not found"}' });
    let data;
    let status = 200;
    if (url.pathname === `/repos/${requestedRepo}`) {
      if (api.beforeRepository) await api.beforeRepository();
      status = api.repositoryStatus;
      data = { full_name: requestedRepo, default_branch: 'main', private: true };
    } else if (url.pathname === `/repos/${requestedRepo}/branches`) {
      status = api.branchesStatus;
      data = api.branches || [{ name: 'main', commit: { sha: sha(5) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } },
        { name: 'model-b/disp', commit: { sha: sha(3) } }];
    } else if (url.pathname === `/repos/${requestedRepo}/commits`) {
      data = api.commits || commits;
    } else if (url.pathname.startsWith(`/repos/${requestedRepo}/commits/`)) {
      data = (api.commits || commits).find(n => url.pathname.endsWith(n.sha));
    }
    if (!data) return route.fulfill({ status: 404, headers, body: '{"message":"Fixture not found"}' });
    try {
      await route.fulfill({ status, headers, body: JSON.stringify(status === 200 ? data : { message: 'Not Found' }) });
    } finally {
      if (url.pathname === `/repos/${requestedRepo}`) api.afterRepository?.();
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

async function showHistory(page) {
  await page.locator('#viewHistory').click();
  await page.locator('#graphViewport').waitFor({ state: 'visible' });
}

async function savedProfiles(page) {
  return page.evaluate(() => {
    const raw = localStorage.getItem('git-pulse-profiles-v1');
    return raw ? JSON.parse(raw).profiles : [];
  });
}

async function savedCredentials(page) {
  return page.evaluate(() => {
    const raw = localStorage.getItem('git-pulse-credentials-v1');
    return raw ? JSON.parse(raw).credentials : [];
  });
}

async function savedAuth(page, repository = repo) {
  const profiles = await savedProfiles(page);
  const profile = profiles.find(item => item.repo === repository);
  if (!profile?.credentialId) return profile?.auth;
  return (await savedCredentials(page)).find(item => item.id === profile.credentialId)?.auth;
}

async function newCredential(page, { encrypted = true, save = true, passwordValue = password } = {}) {
  await page.locator('#credentialSelect').selectOption('');
  await page.locator('#token').fill(secret);
  await page.locator('#remember').check();
  await page.locator('#encryptSaved').setChecked(encrypted);
  if (encrypted && save) await page.locator('#password').fill(passwordValue);
  if (!save) await page.locator('#remember').uncheck();
}

async function selectSavedCredential(page, repository = repo) {
  const profile = (await savedProfiles(page)).find(item => item.repo === repository);
  assert.ok(profile?.credentialId);
  await page.locator('#repo').fill(repository);
  await page.locator('#credentialSelect').selectOption(profile.credentialId);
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
  await check('3D flow rotates, selects commits, and switches to a flat view', async () => {
    await page.locator('#demo').click();
    await page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
    const host = page.locator('.flow-host');
    assert.equal(await host.getAttribute('data-mode'), '3d');
    assert.equal(await page.locator('#graphViewport').isVisible(), false);
    assert.ok(await page.locator('#flowViewport svg.flow-scene').count() > 0);
    assert.equal(await page.locator('#flowViewport .is-arrival').count(), 0,
      'initial history must not be presented as a newly received commit');
    const yaw = await host.getAttribute('data-yaw');
    await page.locator('#flowViewport input[aria-label="旋转视角"]').press('ArrowRight');
    await page.waitForFunction(previous => document.querySelector('.flow-host')?.dataset.yaw !== previous, yaw);
    assert.notEqual(await host.getAttribute('data-yaw'), yaw);
    const first = page.locator('#flowViewport .flow-node').first();
    const selected = await first.getAttribute('data-sha');
    assert.match(selected || '', /^[a-f0-9]{40,64}$/i);
    await first.click();
    assert.ok((await page.locator('#detail').innerText()).includes(selected));
    await capture(page, 'flow-3d-demo.png', 'Rotatable 3D flow with synthetic branches and merges');
    await page.locator('#view2d').click();
    await page.waitForFunction(() => document.querySelector('.flow-host')?.dataset.mode === '2d');
    assert.equal(await host.getAttribute('data-mode'), '2d');
    assert.equal(await page.locator('#flowViewport').isVisible(), true);
    await capture(page, 'flow-flat-demo.png', 'Flat flow layout using the same synthetic Git topology');
    await showHistory(page);
  });
  await check('Synthetic demo renders a parent-linked graph and node details', async () => {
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
    await page.locator('#branchSearch').fill('');
    const branchName = await page.locator('#groups .branch').first().innerText();
    await page.locator('#branchSearch').fill(branchName);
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
    await newCredential(page);
    await page.locator('#authForm button[type=submit]').click();
    await page.locator('#authDialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('commits').textContent === '5');
    const auth = await savedAuth(page);
    assert.equal(auth?.mode, 'password');
    const vault = auth.vault;
    assert.equal(vault.includes(secret), false);
    assert.equal(vault.includes(password), false);
    assert.ok(JSON.parse(vault).cipher);
    assert.ok(apiCount > 0);
    assert.equal(await page.locator('#token').inputValue(), '');
    await showHistory(page);
  });
  await check('Remote commit text is escaped and cannot inject markup', async () => {
    await page.locator('.commitrow').filter({ hasText: '<img src=x' }).click();
    assert.match(await page.locator('#detail').innerText(), /<img src=x/);
    assert.equal(await page.locator('img[src="x"]').count(), 0);
  });
  await check('Lock clears visible private data; wrong password cannot unlock', async () => {
    await page.locator('#lock').click();
    assert.equal(await page.locator('.commitrow').count(), 0);
    assert.equal(await page.locator('#flowViewport .flow-node').count(), 0);
    assert.equal(await page.locator('#commits').innerText(), '—');
    await page.locator('#settings').click();
    await selectSavedCredential(page);
    await page.locator('#password').fill('wrong-password-for-test');
    const before = apiCount;
    await page.locator('#unlock').click();
    await page.waitForFunction(() => document.getElementById('authError').textContent.length > 0);
    assert.equal(apiCount, before);
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await page.locator('#authDialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('commits').textContent === '5');
    await showHistory(page);
  });
  await check('Deleting a saved repository clears its session and keeps the shared credential', async () => {
    await page.locator('#settings').click();
    const credentials = await savedCredentials(page);
    await page.locator('#forget').click();
    assert.equal((await savedProfiles(page)).length, 0);
    assert.deepEqual(await savedCredentials(page), credentials);
    assert.equal(await page.locator('.commitrow').count(), 0);
    assert.equal(await page.locator('#flowViewport .flow-node').count(), 0);
  });
  await check('Connection 404s explain access, retain retry fields, and preserve an existing vault', async () => {
    const retry = await fixtureContext();
    try {
      await retry.page.goto(base, { waitUntil: 'networkidle' });
      await retry.page.locator('#settings').click();
      await retry.page.locator('#repo').fill(repo);
      await newCredential(retry.page);
      const submit = retry.page.locator('#authForm button[type=submit]');
      retry.api.repositoryStatus = 404;
      await submit.click();
      await retry.page.waitForFunction(() => document.getElementById('authError').textContent.includes('Public repositories'));
      assert.equal(await retry.page.locator('#token').inputValue(), secret);
      assert.equal(await retry.page.locator('#password').inputValue(), password);
      assert.equal((await savedProfiles(retry.page)).length, 0);
      assert.equal((await savedCredentials(retry.page)).length, 0);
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
      assert.equal((await savedProfiles(retry.page)).length, 0);
      assert.equal((await savedCredentials(retry.page)).length, 0);

      retry.api.branchesStatus = 200;
      await submit.click();
      await retry.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await retry.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      assert.equal(await retry.page.locator('#token').inputValue(), '');
      assert.equal(await retry.page.locator('#password').inputValue(), '');
      const savedRecords = await savedProfiles(retry.page);
      const savedSecrets = await savedCredentials(retry.page);
      const savedVault = (await savedAuth(retry.page))?.vault;
      assert.ok(savedVault && !savedVault.includes(secret) && !savedVault.includes(password));

      // A failed replacement must neither overwrite a working vault nor keep
      // the previous private graph visible after the attempted switch.
      await retry.page.locator('#settings').click();
      await newCredential(retry.page, { passwordValue: 'different-synthetic-vault-password' });
      retry.api.repositoryStatus = 404;
      await submit.click();
      await retry.page.waitForFunction(() => document.getElementById('authError').textContent.includes('Public repositories'));
      assert.deepEqual(await savedProfiles(retry.page), savedRecords);
      assert.deepEqual(await savedCredentials(retry.page), savedSecrets);
      assert.equal(await retry.page.locator('.commitrow').count(), 0);
      await retry.page.locator('#closeAuth').click();
      await retry.page.waitForFunction(() => document.getElementById('token').value === '' && document.getElementById('password').value === '');
      await retry.page.locator('#settings').click();
      assert.equal(await retry.page.locator('#token').inputValue(), '');
      assert.equal(await retry.page.locator('#password').inputValue(), '');
      retry.api.repositoryStatus = 200;
      await selectSavedCredential(retry.page);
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
      await newCredential(pending.page);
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
      assert.equal((await savedProfiles(pending.page)).length, 0);
      assert.equal((await savedCredentials(pending.page)).length, 0);
      await pending.page.locator('#settings').click();
      assert.equal(await pending.page.locator('#token').inputValue(), '');
      assert.equal(await pending.page.locator('#password').inputValue(), '');
    } finally {
      release();
      await pending.context.close();
    }
  });
  await check('Flow compression expands real chains and distinguishes new merges from initial history', async () => {
    const flow = await fixtureContext();
    flow.api.branches = [
      { name: 'main', commit: { sha: sha(7) } },
      { name: 'agent-17/payments-ledger', commit: { sha: sha(6) } },
    ];
    flow.api.commits = [
      node(7, [4, 6], 'Merge synthetic payment branch'),
      node(6, [5], 'payments ledger validation'),
      node(5, [3], 'payments ledger entries'),
      node(4, [3], 'mainline maintenance'),
      node(3, [2], 'shared branching point'),
      node(2, [1], 'linear baseline refinement'),
      node(1, [], 'synthetic project root'),
    ];
    try {
      await flow.page.goto(base, { waitUntil: 'networkidle' });
      await flow.page.locator('#settings').click();
      await flow.page.locator('#repo').fill(repo);
      await newCredential(flow.page, { save: false });
      await flow.page.locator('#authForm button[type=submit]').click();
      await flow.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await flow.page.waitForFunction(() => document.getElementById('commits').textContent === '7');
      const host = flow.page.locator('.flow-host');
      assert.equal(await host.getAttribute('data-compressed'), 'true');
      const initialCount = await flow.page.locator('#flowViewport .flow-node').count();
      assert.ok(initialCount < 7, 'ordinary linear history should be folded');
      assert.equal(await flow.page.locator('#flowViewport .is-arrival').count(), 0);
      const fold = flow.page.locator('#flowViewport .flow-fold').first();
      await fold.waitFor({ state: 'visible' });
      await fold.click();
      assert.ok(await flow.page.locator('#flowViewport .flow-node').count() > initialCount,
        'expanding a folded segment must reveal actual commit nodes');
      await flow.page.locator('#flowViewport input[aria-label="自动收拢历史"]').uncheck();
      assert.equal(await host.getAttribute('data-compressed'), 'false');
      assert.equal(await flow.page.locator('#flowViewport .flow-node').count(), 7);
      assert.match(await flow.page.locator('#groups').innerText(), /payments|ledger/i,
        'non-hardware branch words must create a repository-specific workflow label');
      assert.doesNotMatch(await flow.page.locator('#groups').innerText(), /CAM \/ 摄像头|DISP \/ 显示/);

      flow.api.commits.unshift(node(8, [7, 6], 'Merge newly received synthetic ledger update'));
      flow.api.branches[0].commit.sha = sha(8);
      await flow.page.locator('#refresh').click();
      await flow.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      assert.ok(await flow.page.locator('#flowViewport .is-merge-arrival').count() > 0,
        'only a newly received multi-parent commit should trigger a merge highlight');
      await flow.page.locator('#lock').click();
      assert.equal(await flow.page.locator('#flowViewport .flow-node').count(), 0);
      assert.equal(await flow.page.locator('#flowViewport .flow-fold').count(), 0);
    } finally {
      await flow.context.close();
    }
  });
  await check('Encrypted sharing copies ciphertext and validates imports before changing a connection', async () => {
    const shared = await fixtureContext();
    try {
      await shared.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await shared.page.goto(base, { waitUntil: 'networkidle' });
      await shared.page.locator('#settings').click();
      await shared.page.locator('#repo').fill(repo);
      await newCredential(shared.page);
      await shared.page.locator('#authForm button[type=submit]').click();
      await shared.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      await shared.page.locator('#shareSettings').click();
      await shared.page.locator('#configDialog').waitFor({ state: 'visible' });
      const exported = await shared.page.locator('#configText').inputValue();
      const settings = JSON.parse(exported);
      assert.equal(settings.repo, repo);
      assert.equal(settings.auth.mode, 'password');
      assert.ok(JSON.parse(settings.auth.vault).cipher);
      assert.equal(exported.includes(secret), false);
      assert.equal(exported.includes(password), false);
      assert.equal(exported.includes('<img src=x'), false);
      assert.doesNotMatch(exported, /"(?:token|password|commits|nodes|groups|credentialId)"\s*:/i);
      assert.equal(await shared.page.locator('#shareWarning').isVisible(), true);
      await shared.page.locator('#shareConsent').check();
      await shared.page.locator('#copyConfig').click();
      const clipboard = await shared.page.evaluate(() => navigator.clipboard.readText());
      assert.deepEqual(JSON.parse(clipboard), settings);

      await shared.page.locator('#configText').fill('{invalid synthetic configuration');
      assert.equal(await shared.page.locator('#importConfig').isEnabled(), false,
        'invalid text must be rejected before it can change a connection');
      await shared.page.waitForFunction(() => document.getElementById('configStatus').textContent.length > 0);
      assert.equal(await shared.page.locator('#repoTitle').innerText(), repo);
      assert.equal(await shared.page.locator('#commits').innerText(), '5');
      assert.ok(await shared.page.locator('#flowViewport .flow-node').count() > 0);

      const sameRepository = { ...settings, view: '2d' };
      await shared.page.evaluate(text => navigator.clipboard.writeText(text), JSON.stringify(sameRepository));
      await shared.page.locator('#pasteConfig').click();
      await shared.page.waitForFunction(() => {
        try { return JSON.parse(document.getElementById('configText').value).view === '2d'; }
        catch { return false; }
      });
      assert.deepEqual(JSON.parse(await shared.page.locator('#configText').inputValue()), sameRepository);
      const beforeImport = shared.api.requests.length;
      const existingProfileIds = new Set((await savedProfiles(shared.page)).map(profile => profile.id));
      await shared.page.locator('#importConfig').click();
      assert.equal(await shared.page.locator('#commits').innerText(), '5',
        'importing the same repository may update its view without discarding its current session');
      assert.equal(shared.api.requests.length, beforeImport, 'import must not automatically use received credentials');
      await shared.page.waitForFunction(() => document.querySelector('.flow-host')?.dataset.mode === '2d');
      if (await shared.page.locator('#configDialog').isVisible()) await shared.page.locator('#closeConfig').click();
      const imported = (await savedProfiles(shared.page)).find(profile => profile.repo === repo && !existingProfileIds.has(profile.id));
      assert.ok(imported, 'import should create a reviewable pending repository card');
      const importedCard = shared.page.locator(`.saved-profile[data-profile-id="${imported.id}"]`);
      assert.match(await importedCard.locator('.saved-profile-state').innerText(), /待连接|待验证/,
        'a newly imported credential must not inherit the active state of another card for the same repository');
      assert.equal(await shared.page.locator('.saved-profile.is-active').count(), 1);
      assert.notEqual(await shared.page.locator('.saved-profile.is-active').getAttribute('data-profile-id'), imported.id);
      await importedCard.locator('.saved-profile-open').click();
      await shared.page.locator('#authDialog').waitFor({ state: 'visible' });
      await shared.page.locator('#password').fill(password);
      await shared.page.locator('#unlock').click();
      await shared.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      assert.equal(await shared.page.locator('#repoTitle').innerText(), repo);
      assert.equal(await shared.page.locator('.saved-profile.is-active').count(), 1);
      assert.equal(await shared.page.locator('.saved-profile.is-active').getAttribute('data-profile-id'), imported.id);
      await shared.page.waitForFunction(() => document.querySelector('.flow-host')?.dataset.mode === '2d');

      await shared.page.locator('#shareSettings').click();
      const otherRepository = { ...sameRepository, repo: 'fixture/another-project', auth: { mode: 'none' } };
      await shared.page.locator('#configText').fill(JSON.stringify(otherRepository));
      await shared.page.locator('#importConfig').click();
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '—');
      assert.equal(await shared.page.locator('.commitrow').count(), 0);
      assert.equal(await shared.page.locator('#flowViewport .flow-node').count(), 0);
      assert.doesNotMatch(await shared.page.locator('#flowViewport').textContent(), /<img src=x|Synthetic display update/);
      assert.equal(shared.api.requests.some(request => request.pathname.startsWith('/repos/fixture/another-project') && request.hasAuthorization), false,
        'importing another repository must never send the old token to it');
    } finally {
      await shared.context.close();
    }
  });
  await check('Plain Token sharing requires consent and one saved credential opens multiple repository cards', async () => {
    const shared = await fixtureContext();
    try {
      await shared.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await shared.page.goto(base, { waitUntil: 'networkidle' });
      await shared.page.locator('#settings').click();
      await shared.page.locator('#repo').fill(repo);
      await newCredential(shared.page, { encrypted: false });
      await shared.page.locator('#authForm button[type=submit]').click();
      await shared.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      const credentials = await savedCredentials(shared.page);
      assert.equal(credentials.length, 1);
      assert.equal(credentials[0].auth.mode, 'plain');
      assert.equal(credentials[0].auth.token, secret);
      assert.equal(JSON.stringify(credentials).includes(password), false);

      await shared.page.locator('#shareSettings').click();
      await shared.page.locator('#configDialog').waitFor({ state: 'visible' });
      assert.match(await shared.page.locator('#shareWarning').innerText(), /Token|令牌/);
      assert.match(await shared.page.locator('#shareWarning').innerText(), /明文|读取|访问|授权/);
      assert.equal(await shared.page.locator('#shareConsent').isChecked(), false);
      const sentinel = 'synthetic-clipboard-before-consent';
      await shared.page.evaluate(text => navigator.clipboard.writeText(text), sentinel);
      if (await shared.page.locator('#copyConfig').isEnabled()) await shared.page.locator('#copyConfig').click();
      assert.equal(await shared.page.evaluate(() => navigator.clipboard.readText()), sentinel,
        'opening a share dialog must not silently copy a plain Token');
      await shared.page.locator('#shareConsent').check();
      await shared.page.locator('#copyConfig').click();
      const exported = JSON.parse(await shared.page.evaluate(() => navigator.clipboard.readText()));
      assert.equal(exported.auth.mode, 'plain');
      assert.equal(exported.auth.token, secret);
      assert.equal(JSON.stringify(exported).includes(password), false);
      await shared.page.locator('#closeConfig').click();

      await shared.page.locator('#lock').click();
      await shared.page.locator('#savedProfiles .saved-profile-open').filter({ hasText: repo }).click();
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      assert.equal(await shared.page.locator('#repoTitle').innerText(), repo);
      const nextRepo = 'fixture/shared-ledger';
      shared.api.repositories.add(nextRepo);
      await shared.page.locator('#addSavedConnection').click();
      await shared.page.locator('#repo').fill(nextRepo);
      await shared.page.locator('#credentialSelect').selectOption(credentials[0].id);
      await shared.page.locator('#remember').check();
      assert.equal(await shared.page.locator('#token').isEnabled(), false);
      await shared.page.locator('#authForm button[type=submit]').click();
      await shared.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await shared.page.waitForFunction(expected => document.getElementById('repoTitle').textContent === expected, nextRepo);
      assert.equal((await savedCredentials(shared.page)).length, 1, 'reusing a Token must not duplicate the saved credential');
      const profiles = await savedProfiles(shared.page);
      assert.equal(profiles.length, 2);
      assert.ok(profiles.every(profile => profile.credentialId === credentials[0].id));
      await shared.page.locator('#savedConnections').screenshot({
        path: `${out}/repository-cards.png`, animations: 'disabled', caret: 'hide', scale: 'css'
      });
      screenshots.push({ file: 'repository-cards.png',
        description: 'Two synthetic repository cards sharing one browser-local Token credential',
        data: 'Synthetic only; no real credentials' });
    } finally {
      await shared.context.close();
    }
  });
  await check('Mobile and reduced-motion layouts remain usable', async () => {
    const small = await fixtureContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await small.page.goto(base, { waitUntil: 'networkidle' });
    await small.page.locator('#demo').click();
    await small.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
    const sizes = await small.page.evaluate(() => ({
      viewport: innerWidth, width: document.documentElement.scrollWidth,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
    }));
    assert.equal(sizes.reduced, true);
    assert.ok(sizes.width <= sizes.viewport + 1, `page horizontally overflows: ${JSON.stringify(sizes)}`);
    assert.equal(await small.page.locator('#lock').isVisible(), true,
      'mobile users must retain a lock action without deleting saved credentials');
    await capture(small.page, 'mobile-flow-demo.png', 'Mobile 3D flow with synthetic data and reduced motion');
    await showHistory(small.page);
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
