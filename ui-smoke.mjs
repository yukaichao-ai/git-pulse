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
const browser = await chromium.launch({ headless: true,
  ...(process.env.PULSE_CHROMIUM_PATH ? { executablePath: process.env.PULSE_CHROMIUM_PATH } : {}) });
const results = [];
const screenshots = [];
const errors = [];
const unexpected = [];
const secret = 'synthetic-browser-token-for-local-test-only';
const password = 'synthetic-vault-password-2027';
const repo = 'fixture/observatory';
const displayPreferenceKey = 'git-pulse-display-preferences-v1';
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

function configureAttentionFixture(api) {
  const names = {
    active: 'feature/current-payments',
    idle: 'legacy/archived-prototype',
    snoozed: 'feature/current-reports',
    pinned: 'legacy/retained-ledger',
  };
  const datedNode = (n, parents, message, daysAgo = 0) => {
    const commit = node(n, parents, message);
    const date = new Date(Date.now() - daysAgo * 86400000).toISOString();
    commit.commit.author.date = date;
    commit.commit.committer.date = date;
    return commit;
  };
  api.branches = [
    { name: 'main', commit: { sha: sha(4) } },
    { name: names.active, commit: { sha: sha(5) } },
    { name: names.idle, commit: { sha: sha(6) } },
    { name: names.snoozed, commit: { sha: sha(7) } },
    { name: names.pinned, commit: { sha: sha(8) } },
  ];
  api.commits = [
    datedNode(8, [2], 'Synthetic retained ledger experiment', 60),
    datedNode(7, [3], 'Synthetic reporting work in progress'),
    datedNode(6, [2], 'Synthetic archived prototype', 60),
    datedNode(5, [3], 'Synthetic current payments work'),
    datedNode(4, [3], 'Synthetic current mainline'),
    datedNode(3, [2], 'Synthetic recent branching point', 2),
    datedNode(2, [1], 'Synthetic earlier shared base', 75),
    datedNode(1, [], 'Synthetic older root', 90),
  ];
  return { names, datedNode };
}

async function fixtureContext(options = {}) {
  const { clock = false, ...contextOptions } = options;
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, ...contextOptions });
  const api = { repositoryStatus: 200, branchesStatus: 200, beforeRepository: null, afterRepository: null,
    beforeBranches: null, afterBranches: null, offline: false, etags: true, revision: 0,
    branches: null, commits: null, requests: [], repositories: new Set([repo]),
    tokens: new Set([secret]), identities: new Map(), resources: new Map() };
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
    const authorization = request.headers().authorization || '';
    const token = authorization.replace(/^Bearer /, '');
    assert.ok(api.tokens.has(token), 'fixtures accept only their explicitly configured synthetic credential');
    const record = { pathname: url.pathname, search: url.search, query: Object.fromEntries(url.searchParams),
      hasAuthorization: Boolean(authorization), credential: token === secret ? 'primary' : token ? 'alternate' : 'anonymous',
      ifNoneMatch: request.headers()['if-none-match'] || '', at: Date.now(), status: null };
    api.requests.push(record);
    apiCount++;
    if (api.offline) { record.status = 'offline'; return route.abort('internetdisconnected'); }
    const requestedRepo = url.pathname.split('/').slice(2, 4).join('/');
    if (!api.repositories.has(requestedRepo)) return route.fulfill({ status: 404, headers, body: '{"message":"Fixture not found"}' });
    const identity = api.identities.get(token) || {};
    let data;
    let status = 200;
    if (url.pathname === `/repos/${requestedRepo}`) {
      if (api.beforeRepository) await api.beforeRepository(record);
      status = api.repositoryStatus;
      data = { full_name: requestedRepo, default_branch: 'main', private: Boolean(token) };
    } else if (url.pathname === `/repos/${requestedRepo}/branches`) {
      if (api.beforeBranches) await api.beforeBranches(record);
      status = api.branchesStatus;
      data = identity.branches || api.branches || [{ name: 'main', commit: { sha: sha(5) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } },
        { name: 'model-b/disp', commit: { sha: sha(3) } }];
    } else if (url.pathname === `/repos/${requestedRepo}/commits`) {
      data = identity.commits || api.commits || commits;
    } else if (url.pathname.startsWith(`/repos/${requestedRepo}/commits/`)) {
      data = (identity.commits || api.commits || commits).find(n => url.pathname.endsWith(n.sha));
    }
    if (!data) return route.fulfill({ status: 404, headers, body: '{"message":"Fixture not found"}' });
    let body = JSON.stringify(status === 200 ? data : { message: 'Not Found' });
    if (status === 200 && api.etags) {
      const key = `${record.credential}:${url.pathname}${url.search}`;
      let resource = api.resources.get(key);
      if (!resource || resource.body !== body) {
        resource = { body, etag: `"synthetic-${++api.revision}"` };
        api.resources.set(key, resource);
      }
      headers.etag = resource.etag;
      if (record.ifNoneMatch === resource.etag) { status = 304; body = ''; }
    }
    record.status = status;
    try {
      await route.fulfill({ status, headers, body });
    } finally {
      if (url.pathname === `/repos/${requestedRepo}`) api.afterRepository?.();
      if (url.pathname === `/repos/${requestedRepo}/branches`) api.afterBranches?.();
    }
  });
  const newPage = async () => {
    const next = await context.newPage();
    next.on('pageerror', e => errors.push(e.message));
    next.on('console', message => {
      if (message.type() === 'error' && /Content Security Policy|Refused to (?:load|execute|apply)/i.test(message.text())) {
        errors.push(message.text());
      }
    });
    next.on('dialog', dialog => dialog.accept());
    return next;
  };
  const page = await newPage();
  if (clock) await page.clock.install();
  return { context, page, api, newPage };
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

async function closeFlowPanels(page) {
  for (const selector of ['details.flow-view-options', 'details.flow-attention']) {
    const details = page.locator(`#flowViewport ${selector}`);
    if (await details.evaluate(element => element.open)) await details.locator('summary').click();
  }
}

async function openViewOptions(page) {
  const attention = page.locator('#flowViewport details.flow-attention');
  if (await attention.evaluate(element => element.open)) await attention.locator('summary').click();
  const details = page.locator('#flowViewport details.flow-view-options');
  if (!(await details.evaluate(element => element.open))) await details.locator('summary').click();
  return details;
}

async function setFlowCompression(page, checked) {
  const details = await openViewOptions(page);
  await details.locator('input[aria-label="自动收拢历史"]').setChecked(checked);
  await details.locator('summary').click();
}

async function openBranchAttention(page) {
  const options = page.locator('#flowViewport details.flow-view-options');
  if (await options.evaluate(element => element.open)) await options.locator('summary').click();
  const details = page.locator('#flowViewport details.flow-attention');
  if (!(await details.evaluate(element => element.open))) {
    await details.locator('summary.flow-attention-summary').click();
  }
  return details;
}

async function setBranchAttention(page, name, action) {
  const details = await openBranchAttention(page);
  await details.locator(`.flow-attention-row[data-branch="${name}"] button[data-action="${action}"]`).click();
}

async function setAutomaticHiding(page, checked) {
  const details = await openBranchAttention(page);
  await details.locator('input[aria-label="收起闲置分支"]').setChecked(checked);
}

async function assertNoFlowCounts(page) {
  const visible = await page.locator('#flowViewport .flow-fold, #flowViewport .flow-counts, #flowViewport .flow-archive, #flowViewport .flow-focus-status, #flowViewport .flow-attention-summary').evaluateAll(elements =>
    elements.filter(element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden')
      .map(element => element.textContent));
  for (const text of visible) assert.doesNotMatch(text, /\p{N}/u,
    'the spatial view must use labels and unobtrusive fold marks instead of visible numeric count badges');
  assert.equal(await page.locator('#graphCount').isVisible(), false,
    'the spatial heading must not restore the removed commit-count badge');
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

async function displayPreferences(page) {
  return page.evaluate(key => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, displayPreferenceKey);
}

async function savedAuth(page, repository = repo) {
  const profiles = await savedProfiles(page);
  const profile = profiles.find(item => item.repo === repository);
  if (!profile?.credentialId) return profile?.auth;
  return (await savedCredentials(page)).find(item => item.id === profile.credentialId)?.auth;
}

async function newCredential(page, { encrypted = true, save = true, passwordValue = password, tokenValue = secret } = {}) {
  await page.locator('#credentialSelect').selectOption('');
  await page.locator('#token').fill(tokenValue);
  await page.locator('#remember').check();
  await page.locator('#encryptSaved').setChecked(encrypted);
  if (encrypted && save) await page.locator('#password').fill(passwordValue);
  if (!save) await page.locator('#remember').uncheck();
}

async function connectFixture(page, { repository = repo, tokenValue = secret, save = true, count = 5 } = {}) {
  await page.locator('#settings').click();
  await page.locator('#repo').fill(repository);
  await newCredential(page, { encrypted: false, save, tokenValue });
  await page.locator('#authForm button[type=submit]').click();
  await page.locator('#authDialog').waitFor({ state: 'hidden' });
  if (count !== null) await page.waitForFunction(expected => document.getElementById('commits').textContent === String(expected), count);
}

async function reopenFixture(page, repository = repo, count = 5) {
  await page.getByRole('button', { name: `打开仓库 ${repository}`, exact: true }).click();
  await page.locator('#authDialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(expected => document.getElementById('commits').textContent === String(expected), count);
}

async function cachedSnapshot(page, tokenValue = secret, repository = repo) {
  return page.evaluate(async ({ repository, tokenValue }) => {
    const { openRepositoryCache } = await import('./cache.js');
    const cache = await openRepositoryCache({ repo: repository, token: tokenValue });
    try { return await cache.load(); } finally { cache.close(); }
  }, { repository, tokenValue });
}

async function waitForCachedSnapshot(page, { tokenValue = secret, repository = repo, count = 5 } = {}) {
  await page.waitForFunction(async ({ repository, tokenValue, count }) => {
    const { openRepositoryCache } = await import('./cache.js');
    const cache = await openRepositoryCache({ repo: repository, token: tokenValue });
    try { return (await cache.load())?.nodes.length === count; } finally { cache.close(); }
  }, { repository, tokenValue, count });
}

async function rawRepositoryStorage(page) {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const records = [];
    let cryptoKeys = 0;
    const inspect = value => {
      if (value instanceof CryptoKey) { cryptoKeys++; return; }
      if (value && typeof value === 'object') for (const child of Object.values(value)) inspect(child);
    };
    for (const entry of databases) {
      if (!entry.name) continue;
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(entry.name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        for (const name of database.objectStoreNames) {
          const rows = await new Promise((resolve, reject) => {
            const request = database.transaction(name).objectStore(name).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          inspect(rows);
          records.push({ database: entry.name, store: name, rows });
        }
      } finally { database.close(); }
    }
    return { encoded: JSON.stringify(records), cryptoKeys };
  });
}

const branchRequests = api => api.requests.filter(request => /\/branches$/.test(request.pathname));
const historyRequests = api => api.requests.filter(request => /\/commits(?:\/|$)/.test(request.pathname));

async function refreshAfterCooldown(page) {
  // Existing scene tests use wall time; their deliberate manual refresh must
  // occur after the shared three-second cooldown introduced by sync economy.
  await page.waitForTimeout(3100);
  await page.locator('#refresh').click();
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
  await check('The default current-development scene owns the viewport and opens details on demand', async () => {
    await page.locator('#demo').click();
    await page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
    const host = page.locator('.flow-host');
    assert.equal(await host.getAttribute('data-mode'), '3d');
    assert.equal(await page.locator('#graphViewport').isVisible(), false);
    assert.ok(await page.locator('#flowViewport svg.flow-scene').count() > 0);
    assert.equal(await page.locator('#flowViewport .is-arrival').count(), 0,
      'initial history must not be presented as a newly received commit');
    const focus = page.locator('#flowViewport input[aria-label="聚焦当前开发"]');
    assert.equal(await focus.isVisible(), true);
    assert.equal(await focus.isChecked(), true);
    assert.equal(await page.locator('#detail').isVisible(), false,
      'the inspector must leave the default graph its full working area until a node is selected');
    assert.equal(await page.locator('.stats').isVisible(), false,
      'numeric dashboard cards must not displace the spatial work area');
    assert.equal(await page.locator('#flowViewport details.flow-view-options').evaluate(element => element.open), false);
    assert.equal(await page.locator('#flowViewport details.flow-attention').evaluate(element => element.open), false);
    const sceneSize = await page.locator('#flowViewport .flow-stage').evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height, top: rect.top, viewportWidth: innerWidth, viewportHeight: innerHeight };
    });
    assert.ok(sceneSize.width >= sceneSize.viewportWidth * .6, `the current work graph is too narrow: ${JSON.stringify(sceneSize)}`);
    assert.ok(sceneSize.height >= 340, `the current work graph is too short: ${JSON.stringify(sceneSize)}`);
    assert.ok(sceneSize.top < sceneSize.viewportHeight * .5, `the current work graph begins below the useful viewport: ${JSON.stringify(sceneSize)}`);
    assert.equal(await page.locator('#flowViewport .flow-node.is-head:not(.is-main-head)').count(), 5,
      'the initial demo must show parallel development immediately, including the storage branch');
    const frontierLabels = await page.locator('#flowViewport').evaluate(element => {
      const heads = [...element.querySelectorAll('.flow-node.is-head')];
      return heads.map(head => {
        const label = head.querySelector('.flow-node-label'), box = label?.getBoundingClientRect();
        return { visible: Boolean(label && !label.hidden && box.width && box.height),
          coversOtherHead: box ? heads.some(other => {
            if (other === head) return false;
            const dot = other.querySelector('.flow-node-dot').getBoundingClientRect();
            return box.left < dot.right && box.right > dot.left && box.top < dot.bottom && box.bottom > dot.top;
          }) : false };
      });
    });
    assert.equal(frontierLabels.every(label => label.visible && !label.coversOtherHead), true,
      'every current branch must keep a readable name without covering another branch head');
    const focusedCount = await page.locator('#flowViewport .flow-node').count();
    await assertNoFlowCounts(page);
    await capture(page, 'flow-focus-demo.png', 'Default wide current-development view with synthetic parallel work, no count badges, and the inspector closed');

    const yaw = await host.getAttribute('data-yaw');
    const options = await openViewOptions(page);
    await options.locator('input[aria-label="旋转视角"]').press('ArrowRight');
    await page.waitForFunction(previous => document.querySelector('.flow-host')?.dataset.yaw !== previous, yaw);
    assert.notEqual(await host.getAttribute('data-yaw'), yaw);
    await closeFlowPanels(page);
    const first = page.locator('#flowViewport .flow-node.is-head:not(.is-main-head)').first();
    const selected = await first.getAttribute('data-sha');
    assert.match(selected || '', /^[a-f0-9]{40,64}$/i);
    await first.click();
    assert.equal(await page.locator('#detail').isVisible(), true);
    assert.ok((await page.locator('#detail').innerText()).includes(selected));
    await capture(page, 'flow-focus-detail.png', 'A selected synthetic active branch opens its actual commit details beside the focused graph');
    await page.locator('#inspectorToggle').click();
    assert.equal(await page.locator('#detail').isVisible(), false);
    await page.locator('#inspectorToggle').click();
    assert.equal(await page.locator('#detail').isVisible(), true);
    assert.ok((await page.locator('#detail').innerText()).includes(selected));
    await page.locator('#inspectorToggle').click();
    await focus.uncheck();
    assert.ok(await page.locator('#flowViewport .flow-node').count() > focusedCount,
      'turning focus off must recover older integrated paths without changing the repository');
    await assertNoFlowCounts(page);
    await capture(page, 'flow-3d-demo.png', 'Optional full-history 3D view of synthetic branches and merges, with unobtrusive count-free fold marks');
    await page.locator('#view2d').click();
    await page.waitForFunction(() => document.querySelector('.flow-host')?.dataset.mode === '2d');
    assert.equal(await host.getAttribute('data-mode'), '2d');
    assert.equal(await page.locator('#flowViewport').isVisible(), true);
    await assertNoFlowCounts(page);
    await capture(page, 'flow-flat-demo.png', 'Optional full-history flat flow using the same synthetic Git topology');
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
    const count = await page.locator('#commits').textContent();
    await page.waitForFunction(previous => document.getElementById('commits').textContent !== previous,
      count, { timeout: 20000 });
    const pause = page.locator('#pause');
    if (await pause.count()) {
      await pause.click();
      const paused = await page.locator('#commits').textContent();
      await page.waitForTimeout(7000);
      assert.equal(await page.locator('#commits').textContent(), paused);
      await pause.click();
    }
  });
  await check('Parallel demo work visibly merges and then settles into a clean mainline', async () => {
    const cycle = await fixtureContext();
    try {
      await cycle.page.goto(`${base}/?demo=1`, { waitUntil: 'networkidle' });
      await cycle.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
      const host = cycle.page.locator('#flowViewport');
      assert.equal(await host.locator('.flow-node.is-head:not(.is-main-head)').count(), 5);
      assert.equal(await host.locator('.is-arrival').count(), 0);
      await cycle.page.waitForFunction(() => document.querySelector('.flow-focus-status')?.dataset.reason === 'integrating'
        && document.querySelector('#flowViewport .flow-node.is-merge-arrival'), undefined, { timeout: 35000 });
      const convergence = await host.evaluate(element => {
        const merge = element.querySelector('.flow-node.is-merge-arrival');
        const parents = [...element.querySelectorAll('.flow-edge')]
          .filter(edge => edge.dataset.child === merge.dataset.sha).map(edge => edge.dataset.parent);
        return { merge: merge.dataset.sha, parents, allParentsVisible: parents.every(parent =>
          element.querySelector(`.flow-node[data-sha="${parent}"]`)) };
      });
      assert.match(convergence.merge, /^[a-f0-9]{40}$/i);
      assert.ok(convergence.parents.length >= 6,
        'the first integration must include the prior mainline, the four working directions, and storage');
      assert.equal(convergence.allParentsVisible, true,
        'the short merge animation must retain the real contributing parent nodes');
      await assertNoFlowCounts(cycle.page);
      await capture(cycle.page, 'flow-merge-demo.png', 'A newly observed synthetic merge briefly retains its real contributing branch paths');
      await cycle.page.waitForFunction(() => document.querySelector('.flow-focus-status')?.dataset.reason === 'integrated'
        && document.querySelectorAll('#flowViewport .flow-node').length === 1, undefined, { timeout: 7000 });
      assert.equal(await host.locator('.flow-node').getAttribute('data-sha'), convergence.merge);
      assert.equal(await host.locator('.flow-node.is-head:not(.is-main-head)').count(), 0,
        'the storage example must not pin old development history open forever');
      assert.equal(cycle.api.requests.length, 0, 'the demonstration must remain independent of GitHub credentials');
      await capture(cycle.page, 'flow-integrated-demo.png', 'After the merge finishes, focused synthetic development contracts to the current mainline');
    } finally {
      await cycle.context.close();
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
  await check('Webpage fullscreen preserves the live graph, fills desktop and mobile viewports, and exits accessibly without requests', async () => {
    const expanded = await fixtureContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    configureAttentionFixture(expanded.api);
    expanded.context.setDefaultTimeout(8000);
    expanded.context.setDefaultNavigationTimeout(15000);
    const full = expanded.page;
    const toggle = full.locator('#pageFullscreen');
    const graphState = () => full.locator('#flowViewport').evaluate(element => ({
      yaw: element.dataset.yaw, zoom: element.dataset.zoom,
      selected: element.querySelector('.flow-node.is-selected')?.dataset.sha,
      nodes: [...element.querySelectorAll('.flow-node')].map(node => node.dataset.sha).sort(),
      edges: element.querySelectorAll('.flow-edge').length,
    }));
    const assertVisibleBounds = async (locator, label, hitTarget = false) => {
      const bounds = await locator.evaluate(element => {
        const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
        return { left, top, right, bottom, width, height, viewportWidth: innerWidth, viewportHeight: innerHeight,
          reachable: element.contains(document.elementFromPoint(left + width / 2, top + height / 2)) };
      });
      assert.ok(bounds.width > 0 && bounds.height > 0 && bounds.left >= -1 && bounds.top >= -1 &&
        bounds.right <= bounds.viewportWidth + 1 && bounds.bottom <= bounds.viewportHeight + 1,
      `${label} must remain inside the viewport: ${JSON.stringify(bounds)}`);
      if (hitTarget) assert.equal(bounds.reachable, true, `${label} must not be clipped or covered`);
      return bounds;
    };
    const assertExpandedLayout = async () => {
      await full.waitForFunction(() => {
        const stage = document.querySelector('#flowViewport .flow-stage');
        const viewBox = document.querySelector('#flowViewport .flow-scene')?.viewBox.baseVal;
        return stage?.clientWidth > 0 && stage?.clientHeight > 0 && viewBox &&
          Math.abs(viewBox.width - stage.clientWidth) <= 1 && Math.abs(viewBox.height - stage.clientHeight) <= 1;
      });
      const panel = await assertVisibleBounds(full.locator('.graphpanel'), 'expanded graph panel');
      assert.ok(Math.abs(panel.left) <= 1 && Math.abs(panel.top) <= 1 &&
        Math.abs(panel.width - panel.viewportWidth) <= 1 && Math.abs(panel.height - panel.viewportHeight) <= 1,
      `webpage fullscreen must fill the viewport: ${JSON.stringify(panel)}`);
      await assertVisibleBounds(toggle, 'webpage fullscreen exit', true);
      await assertVisibleBounds(full.locator('#flowViewport .flow-stage'), 'flow canvas');
      await assertVisibleBounds(full.locator('#flowViewport .flow-node.is-selected .flow-node-dot'), 'selected node');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.equal((await toggle.innerText()).trim(), '退出网页全屏');
      assert.equal(await full.locator('body.page-fullscreen .graphpanel.is-expanded').count(), 1);
      assert.equal(await full.evaluate(() => document.fullscreenElement === null), true,
        'webpage fullscreen must keep browser chrome rather than invoke native fullscreen');
    };
    try {
      await full.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(full, { save: false, count: 8 });
      await full.waitForFunction(() => document.body.dataset.busy === 'false');
      await full.locator('#pause').click();
      assert.equal(await full.locator('body').getAttribute('data-paused'), 'true');
      const requestsBefore = expanded.api.requests.length;
      const options = await openViewOptions(full);
      await options.locator('input[aria-label="旋转视角"]').press('ArrowRight');
      await options.locator('input[aria-label="缩放"]').press('ArrowRight');
      await closeFlowPanels(full);
      await full.locator(`#flowViewport .flow-node[data-sha="${sha(5)}"]`).click();
      await full.locator('#inspectorToggle').click();
      await toggle.focus();
      const scrollBefore = await full.evaluate(() => {
        window.scrollTo({ top: Math.min(80, document.documentElement.scrollHeight - innerHeight), behavior: 'instant' });
        return { x: scrollX, y: scrollY };
      });
      assert.ok(scrollBefore.y > 0, 'the fixture must exercise restoration from a genuinely scrolled page');
      const initialState = await graphState();
      await toggle.click();
      await assertExpandedLayout();
      assert.deepEqual(await graphState(), initialState, 'expanding must preserve selected commit, camera and graph topology');
      assert.equal(await full.locator('#fullscreen').isVisible(), true, 'native fullscreen remains a separate action');
      assert.equal(await full.locator('#branchSearch').evaluate(element => Boolean(element.closest('[inert]'))), true);
      const lockedScroll = await full.evaluate(() => ({ x: scrollX, y: scrollY }));
      await full.locator('#flowViewport .flow-stage').hover();
      await full.mouse.wheel(0, 500);
      await toggle.focus();
      await full.keyboard.press('/');
      assert.equal(await full.evaluate(() => document.activeElement?.id), 'pageFullscreen',
        'the hidden sidebar search shortcut must not steal focus');
      assert.deepEqual(await full.evaluate(() => ({ x: scrollX, y: scrollY })), lockedScroll,
        'scrolling the graph must not move the background page');

      await full.locator('#view2d').click();
      await full.waitForFunction(() => document.querySelector('#flowViewport')?.dataset.mode === '2d');
      await assertExpandedLayout();
      assert.deepEqual(await graphState(), initialState, 'the flat view must retain camera settings, selection and topology');
      await showHistory(full);
      await assertVisibleBounds(full.locator('#graphViewport'), 'commit history viewport');
      assert.equal(await full.locator('.commitrow.selected').getAttribute('data-sha'), initialState.selected);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await full.locator('#view3d').click();
      await full.waitForFunction(() => document.querySelector('#flowViewport')?.dataset.mode === '3d');
      await assertExpandedLayout();
      assert.deepEqual(await graphState(), initialState, 'returning from history must preserve the original graph and camera');
      await capture(full, 'web-fullscreen.png', 'Webpage fullscreen with synthetic repository data at 1440 by 900; browser fullscreen is inactive');

      const menu = await openViewOptions(full);
      await full.keyboard.press('Escape');
      assert.equal(await menu.evaluate(element => element.open), false, 'Escape closes the open display menu first');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await full.locator('#flowViewport .flow-node.is-selected').click();
      assert.equal(await full.locator('#detail').isVisible(), true);
      await assertVisibleBounds(full.locator('.details'), 'node details overlay');
      await assertVisibleBounds(full.locator('#closeInspector'), 'node details close button', true);
      await full.locator('#closeInspector').click();
      assert.equal(await full.locator('#detail').isVisible(), false);
      await full.locator('#inspectorToggle').click();
      await full.keyboard.press('Escape');
      assert.equal(await full.locator('#detail').isVisible(), false, 'Escape closes node details before leaving webpage fullscreen');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await full.keyboard.press('Escape');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      assert.equal((await toggle.innerText()).trim(), '网页全屏');
      assert.equal(await full.locator('body.page-fullscreen, .graphpanel.is-expanded').count(), 0);
      assert.equal(await full.evaluate(() => document.activeElement?.id), 'pageFullscreen');
      assert.deepEqual(await full.evaluate(() => ({ x: scrollX, y: scrollY })), scrollBefore,
        'leaving webpage fullscreen must restore the original scroll position');
      assert.equal(await full.locator('#branchSearch').evaluate(element => Boolean(element.closest('[inert]'))), false);

      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await full.setViewportSize(viewport);
        await toggle.click();
        await assertExpandedLayout();
        const mobileOptions = await openViewOptions(full);
        await assertVisibleBounds(mobileOptions.locator('.flow-view-options-body'), 'mobile display menu');
        await mobileOptions.locator('.flow-fit').scrollIntoViewIfNeeded();
        await assertVisibleBounds(mobileOptions.locator('.flow-fit'), 'display menu final action', true);
        const attention = await openBranchAttention(full);
        const attentionBody = attention.locator('.flow-attention-body');
        await assertVisibleBounds(attentionBody, 'mobile branch management menu');
        const lastAction = attention.locator('.flow-attention-actions button').last();
        await lastAction.scrollIntoViewIfNeeded();
        await assertVisibleBounds(lastAction, 'branch menu final action after scrolling', true);
        const scrollers = await attentionBody.evaluate(element => [element, element.querySelector('.flow-attention-list')]
          .filter(Boolean).map(item => ({ overflow: getComputedStyle(item).overflowY,
            hasOverflow: item.scrollHeight > item.clientHeight + 1, scrollTop: item.scrollTop })));
        for (const scroller of scrollers.filter(item => item.hasOverflow)) {
          assert.match(scroller.overflow, /auto|scroll/, 'overflowing menu content must remain scrollable');
        }
        if (scrollers.some(item => item.hasOverflow)) assert.ok(scrollers.some(item => item.scrollTop > 0),
          'reaching the final branch action must scroll the overflowing menu');
        await full.keyboard.press('Escape');
        assert.equal(await attention.evaluate(element => element.open), false);
        assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-pressed'), 'false', 'the exit button must work on both mobile orientations');
        assert.equal(await full.locator('body.page-fullscreen, .graphpanel.is-expanded').count(), 0);
        assert.equal(await full.evaluate(() => document.activeElement?.id), 'pageFullscreen');
      }
      assert.equal(expanded.api.requests.length, requestsBefore,
        'fullscreen, resizing, view switches, menus and node details must reuse loaded data without additional GitHub requests');
    } finally { await expanded.context.close(); }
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
    assert.equal(await page.locator('#commits').textContent(), '—');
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
    const historicalDate = new Date(Date.now() - 60 * 86400000).toISOString();
    for (const commit of flow.api.commits.filter(commit => [sha(1), sha(2), sha(3)].includes(commit.sha))) {
      commit.commit.author.date = historicalDate;
      commit.commit.committer.date = historicalDate;
    }
    try {
      await flow.page.goto(base, { waitUntil: 'networkidle' });
      await flow.page.locator('#settings').click();
      await flow.page.locator('#repo').fill(repo);
      await newCredential(flow.page, { save: false });
      await flow.page.locator('#authForm button[type=submit]').click();
      await flow.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await flow.page.waitForFunction(() => document.getElementById('commits').textContent === '7');
      const host = flow.page.locator('.flow-host');
      await flow.page.locator('#flowViewport input[aria-label="聚焦当前开发"]').uncheck();
      assert.equal(await host.getAttribute('data-compressed'), 'true');
      await assertNoFlowCounts(flow.page);
      const initialCount = await flow.page.locator('#flowViewport .flow-node').count();
      assert.ok(initialCount < 7, 'ordinary linear history should be folded');
      assert.equal(await flow.page.locator('#flowViewport .is-arrival').count(), 0);
      const fold = flow.page.locator('#flowViewport .flow-fold').first();
      await fold.waitFor({ state: 'visible' });
      for (const text of await flow.page.locator('#flowViewport .flow-fold').allTextContents()) {
        assert.doesNotMatch(text, /\p{N}/u, 'fold markers must not display numeric commit counts');
      }
      assert.match(await fold.getAttribute('aria-label'), /展开/);
      const appearance = async number => flow.page.locator(`#flowViewport .flow-node[data-sha="${sha(number)}"]`).evaluate(element => ({
        scale: Number(element.dataset.scale), opacity: Number(element.dataset.opacity),
      }));
      const mainAppearance = await appearance(7);
      const oldAppearance = await appearance(1);
      assert.ok(Number.isFinite(mainAppearance.scale) && Number.isFinite(oldAppearance.scale));
      assert.ok(mainAppearance.scale > oldAppearance.scale, 'the main head must be larger than old history in compressed mode');
      assert.ok(mainAppearance.opacity > oldAppearance.opacity, 'old history must be visually quieter than the main head');
      await flow.page.locator(`#flowViewport .flow-node[data-sha="${sha(1)}"]`).click();
      await flow.page.waitForFunction(({ head, previous }) => Number(document.querySelector(`.flow-node[data-sha="${head}"]`)?.dataset.scale) > previous,
        { head: sha(1), previous: oldAppearance.scale });
      const selectedAppearance = await appearance(1);
      assert.ok(selectedAppearance.opacity >= mainAppearance.opacity, 'selecting an old commit must restore its legibility');
      await flow.page.locator(`#flowViewport .flow-node[data-sha="${sha(7)}"]`).click();
      await fold.click();
      assert.ok(await flow.page.locator('#flowViewport .flow-node').count() > initialCount,
        'expanding a folded segment must reveal actual commit nodes');
      await setFlowCompression(flow.page, false);
      assert.equal(await host.getAttribute('data-compressed'), 'false');
      assert.equal(await flow.page.locator('#flowViewport .flow-node').count(), 7);
      assert.equal(await flow.page.locator('#flowViewport .flow-node').evaluateAll(nodes => nodes.every(element =>
        Number(element.dataset.scale) === 1 && Number(element.dataset.opacity) === 1)), true,
      'turning compression off must restore the uniform base appearance');
      assert.match(await flow.page.locator('#groups').innerText(), /payments|ledger/i,
        'non-hardware branch words must create a repository-specific workflow label');
      assert.doesNotMatch(await flow.page.locator('#groups').innerText(), /CAM \/ 摄像头|DISP \/ 显示/);

      await setFlowCompression(flow.page, true);
      flow.api.commits.unshift(node(8, [7, 6], 'Merge newly received synthetic ledger update'));
      flow.api.branches[0].commit.sha = sha(8);
      await refreshAfterCooldown(flow.page);
      await flow.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      assert.ok(await flow.page.locator('#flowViewport .is-merge-arrival').count() > 0,
        'only a newly received multi-parent commit should trigger a merge highlight');
      const arrivalAppearance = await appearance(8);
      const remainingHistoryAppearance = await appearance(1);
      assert.ok(arrivalAppearance.scale > remainingHistoryAppearance.scale);
      assert.ok(arrivalAppearance.opacity > remainingHistoryAppearance.opacity,
        'a newly received merge must remain legible above the compressed old history');
      await flow.page.locator('#lock').click();
      assert.equal(await flow.page.locator('#flowViewport .flow-node').count(), 0);
      assert.equal(await flow.page.locator('#flowViewport .flow-fold').count(), 0);
    } finally {
      await flow.context.close();
    }
  });
  await check('Active-development focus restores history, survives sharing, and contracts after a real merge', async () => {
    const focused = await fixtureContext();
    focused.api.branches = [
      { name: 'main', commit: { sha: sha(5) } },
      { name: 'agent-17/payments-ledger', commit: { sha: sha(7) } },
    ];
    focused.api.commits = [
      node(7, [6], 'payments ledger active validation'),
      node(6, [4], 'payments ledger active implementation'),
      node(5, [4], 'current mainline maintenance'),
      node(4, [3], 'current development branching point'),
      node(3, [2], 'integrated historical refinement'),
      node(2, [1], 'integrated historical baseline'),
      node(1, [], 'synthetic historical root'),
    ];
    try {
      await focused.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await focused.page.goto(base, { waitUntil: 'networkidle' });
      await focused.page.locator('#settings').click();
      await focused.page.locator('#repo').fill(repo);
      await newCredential(focused.page, { save: false });
      await focused.page.locator('#authForm button[type=submit]').click();
      await focused.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await focused.page.waitForFunction(() => document.getElementById('commits').textContent === '7');
      await focused.page.locator('#pause').click();
      const host = focused.page.locator('#flowViewport');
      const focus = host.locator('input[aria-label="聚焦当前开发"]');
      assert.equal(await focus.isChecked(), true, 'active-development focus must be the default');
      assert.equal(await host.getAttribute('data-focus-active'), 'true');
      await setFlowCompression(focused.page, false);
      assert.equal(await host.locator('.flow-node').count(), 4,
        'only the active branch, its branching point, and the current mainline should remain');
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(1)}"]`).count(), 0);
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(4)}"]`).count(), 1);
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(7)}"]`).count(), 1);
      assert.equal(await focused.page.locator('#commits').textContent(), '7', 'hidden history remains loaded');

      await focus.uncheck();
      assert.equal(await host.getAttribute('data-focus-active'), 'false');
      assert.equal(await host.locator('.flow-node').count(), 7);
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(1)}"]`).count(), 1);
      await focused.page.locator('#shareSettings').click();
      await focused.page.locator('#shareConsent').check();
      await focused.page.locator('#copyConfig').click();
      const sharedText = await focused.page.evaluate(() => navigator.clipboard.readText());
      const sharedConfig = JSON.parse(sharedText);
      assert.equal(sharedConfig.flow.focusActive, false, 'sharing must retain an explicitly disabled focus setting');
      assert.equal(sharedConfig.flow.compressed, false);
      await focused.page.locator('#closeConfig').click();

      await focus.check();
      assert.equal(await host.locator('.flow-node').count(), 4, 're-enabling focus must hide the old prefix again');
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(1)}"]`).count(), 0);
      await focused.page.locator('#shareSettings').click();
      await focused.page.locator('#configText').fill(sharedText);
      const beforeImport = focused.api.requests.length;
      await focused.page.locator('#importConfig').click();
      await focused.page.waitForFunction(() => document.querySelector('#flowViewport')?.dataset.focusActive === 'false');
      assert.equal(await focus.isChecked(), false);
      assert.equal(await host.locator('.flow-node').count(), 7, 'imported focus=false must restore the full loaded history');
      assert.equal(focused.api.requests.length, beforeImport);
      await focused.page.locator('#closeConfig').click();

      const legacyConfig = structuredClone(sharedConfig);
      delete legacyConfig.flow.focusActive;
      await focused.page.locator('#shareSettings').click();
      await focused.page.locator('#configText').fill(JSON.stringify(legacyConfig));
      const beforeLegacyImport = focused.api.requests.length;
      await focused.page.locator('#importConfig').click();
      await focused.page.waitForFunction(() => document.querySelector('#flowViewport')?.dataset.focusActive === 'true');
      assert.equal(await focus.isChecked(), true, 'configurations without focusActive must use the new default');
      assert.equal(await host.locator('.flow-node').count(), 4);
      assert.equal(focused.api.requests.length, beforeLegacyImport);
      await focused.page.locator('#closeConfig').click();

      focused.api.commits.unshift(node(8, [5, 7], 'Merge the active synthetic payments branch'));
      focused.api.branches[0].commit.sha = sha(8);
      await refreshAfterCooldown(focused.page);
      await focused.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      await focused.page.waitForFunction(() => document.querySelector('.flow-focus-status')?.dataset.reason === 'integrating');
      assert.equal(await host.locator(`.flow-node.is-merge-arrival[data-sha="${sha(8)}"]`).count(), 1);
      assert.equal(await host.locator(`.flow-edge[data-child="${sha(8)}"][data-parent="${sha(7)}"]`).count(), 1,
        'the merge arrival must show the real active-branch parent before its path is filed into history');
      await focused.page.waitForFunction(() => document.querySelectorAll('#flowViewport .flow-node').length === 1
        && document.querySelector('.flow-focus-status')?.dataset.reason === 'integrated', undefined, { timeout: 7000 });
      assert.equal(await host.locator('.flow-node').count(), 1,
        'after its merge transition, the focused graph should contract to the current main head');
      assert.equal(await host.locator('.flow-node').getAttribute('data-sha'), sha(8));
      assert.equal(await focused.page.locator('#branches').textContent(), '2', 'focusing must not remove the remote branch');
      await focus.uncheck();
      assert.equal(await host.locator('.flow-node').count(), 8, 'all original nodes and the new merge remain recoverable');
      assert.equal(await host.locator(`.flow-node[data-sha="${sha(7)}"]`).count(), 1);
    } finally {
      await focused.context.close();
    }
  });
  await check('Branch attention handles idle, snooze, pin, sharing, and an old-dated new head without claiming a merge', async () => {
    const attention = await fixtureContext();
    const { names, datedNode } = configureAttentionFixture(attention.api);
    try {
      await attention.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await attention.page.goto(base, { waitUntil: 'networkidle' });
      await attention.page.locator('#settings').click();
      await attention.page.locator('#repo').fill(repo);
      await newCredential(attention.page, { save: false });
      await attention.page.locator('#authForm button[type=submit]').click();
      await attention.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await attention.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      await attention.page.locator('#pause').click();
      const host = attention.page.locator('#flowViewport');
      const focus = host.locator('input[aria-label="聚焦当前开发"]');
      const autoHide = host.locator('input[aria-label="收起闲置分支"]');
      const inactivity = host.locator('select.flow-inactive-minutes');
      const row = name => host.locator(`.flow-attention-row[data-branch="${name}"]`);
      const shown = n => host.locator(`.flow-node[data-sha="${sha(n)}"]`);
      await setFlowCompression(attention.page, false);
      await openBranchAttention(attention.page);
      assert.equal(await autoHide.isChecked(), true);
      assert.equal(await inactivity.inputValue(), '10080');
      assert.equal(await host.locator('select.flow-inactivity-mode').inputValue(), 'auto');
      assert.equal(await inactivity.isVisible(), false);
      assert.match(await host.locator('.flow-inactive-policy').innerText(), /样本不足/);
      assert.equal(await host.getAttribute('data-deferred-count'), '2');
      assert.equal(await row(names.idle).getAttribute('data-status'), 'inactive');
      assert.equal(await row(names.pinned).getAttribute('data-status'), 'inactive');
      assert.equal(await row(names.active).getAttribute('data-status'), 'active');
      assert.equal(await shown(6).count(), 0);
      assert.equal(await shown(8).count(), 0);
      assert.equal(await shown(4).count(), 1);
      assert.equal(await row('main').count(), 0, 'main must not have a snooze or pin control');
      assert.equal(await host.locator('.flow-node').count(), 4);
      assert.equal(await attention.page.locator('#branches').textContent(), '5');

      await setBranchAttention(attention.page, names.pinned, 'pin');
      assert.equal(await row(names.pinned).getAttribute('data-status'), 'pinned');
      assert.equal(await shown(8).count(), 1, 'a pinned old branch must remain in the active view');
      await setBranchAttention(attention.page, names.snoozed, 'snooze');
      assert.equal(await row(names.snoozed).getAttribute('data-status'), 'snooze');
      assert.equal(await shown(7).count(), 0);
      assert.equal(await host.getAttribute('data-deferred-count'), '2');
      await capture(attention.page, 'flow-branch-attention.png', 'Synthetic branch attention controls with active, idle, snoozed, and pinned branches');

      await setAutomaticHiding(attention.page, false);
      assert.equal(await host.getAttribute('data-auto-hide-inactive'), 'false');
      assert.equal(await inactivity.inputValue(), '10080', 'switching automatic hiding off must keep the remembered manual period');
      assert.equal(await shown(6).count(), 1, 'the automatic idle branch must return when its switch is off');
      assert.equal(await shown(7).count(), 0, 'manual current-head snoozes must remain effective with automatic hiding off');
      assert.equal(await host.getAttribute('data-deferred-count'), '1');

      await attention.page.locator('#shareSettings').click();
      await attention.page.locator('#shareConsent').check();
      await attention.page.locator('#copyConfig').click();
      const sharedText = await attention.page.evaluate(() => navigator.clipboard.readText());
      const sharedConfig = JSON.parse(sharedText);
      assert.equal(sharedConfig.flow.autoHideInactive, false);
      assert.equal(sharedConfig.flow.inactivityMode, 'auto');
      assert.equal(sharedConfig.flow.manualInactiveMinutes, 10080);
      assert.deepEqual([...sharedConfig.flow.branchRules].sort((a, b) => a.name.localeCompare(b.name)), [
        { name: names.snoozed, mode: 'snooze', sha: sha(7) },
        { name: names.pinned, mode: 'pin' },
      ].sort((a, b) => a.name.localeCompare(b.name)));
      await attention.page.locator('#closeConfig').click();

      await setAutomaticHiding(attention.page, true);
      assert.equal(await shown(6).count(), 0, 're-enabling automatic hiding must restore the previous idle period');
      assert.equal(await shown(7).count(), 0);
      assert.equal(await host.getAttribute('data-deferred-count'), '2');

      await setBranchAttention(attention.page, names.snoozed, 'auto');
      assert.equal(await row(names.snoozed).getAttribute('data-status'), 'active');
      assert.equal(await shown(7).count(), 1, 'restoring automatic attention must remove the current-head snooze');
      await setBranchAttention(attention.page, names.pinned, 'auto');
      assert.equal(await row(names.pinned).getAttribute('data-status'), 'active');
      await setAutomaticHiding(attention.page, false);
      assert.equal(await host.getAttribute('data-auto-hide-inactive'), 'false');
      assert.equal(await host.getAttribute('data-deferred-count'), '0');
      assert.equal(await shown(6).count(), 1, 'disabling automatic inactivity must reveal old unmerged work');

      await attention.page.locator('#shareSettings').click();
      await attention.page.locator('#configText').fill(sharedText);
      const beforeImport = attention.api.requests.length;
      await attention.page.locator('#importConfig').click();
      await attention.page.waitForFunction(() => document.querySelector('#flowViewport')?.dataset.inactivityMode === 'auto' && document.querySelector('#flowViewport')?.dataset.manualInactiveMinutes === '10080');
      assert.equal(attention.api.requests.length, beforeImport);
      assert.equal(await autoHide.isChecked(), false, 'sharing must round-trip a disabled automatic hiding switch');
      assert.equal(await row(names.snoozed).getAttribute('data-status'), 'snooze');
      assert.equal(await row(names.pinned).getAttribute('data-status'), 'pinned');
      assert.equal(await shown(6).count(), 1);
      assert.equal(await shown(7).count(), 0);
      assert.equal(await shown(8).count(), 1);
      await attention.page.locator('#closeConfig').click();

      const legacyConfig = structuredClone(sharedConfig);
      delete legacyConfig.flow.autoHideInactive;
      delete legacyConfig.flow.inactivityMode;
      delete legacyConfig.flow.manualInactiveMinutes;
      legacyConfig.flow.inactiveDays = 14;
      delete legacyConfig.flow.branchRules;
      await attention.page.locator('#shareSettings').click();
      await attention.page.locator('#configText').fill(JSON.stringify(legacyConfig));
      const beforeLegacyImport = attention.api.requests.length;
      await attention.page.locator('#importConfig').click();
      assert.equal(attention.api.requests.length, beforeLegacyImport);
      assert.equal(await autoHide.isChecked(), true, 'older configuration must default to automatic hiding enabled');
      assert.equal(await inactivity.inputValue(), '20160');
      assert.equal(await host.locator('select.flow-inactivity-mode').inputValue(), 'manual');
      assert.equal(await row(names.snoozed).getAttribute('data-status'), 'active');
      await attention.page.locator('#closeConfig').click();
      await attention.page.locator('#shareSettings').click();
      const normalizedLegacy = JSON.parse(await attention.page.locator('#configText').inputValue());
      assert.equal(normalizedLegacy.flow.autoHideInactive, true);
      assert.equal(normalizedLegacy.flow.inactivityMode, 'manual');
      assert.equal(normalizedLegacy.flow.manualInactiveMinutes, 20160);
      assert.equal(Object.hasOwn(normalizedLegacy.flow, 'inactiveDays'), false);
      assert.deepEqual(normalizedLegacy.flow.branchRules, []);
      await attention.page.locator('#closeConfig').click();

      for (const name of Object.values(names)) await setBranchAttention(attention.page, name, 'snooze');
      assert.equal(await host.getAttribute('data-deferred-count'), '4');
      assert.equal(await host.locator('.flow-node').count(), 1);
      assert.equal(await shown(4).count(), 1);
      assert.notEqual(await host.locator('.flow-focus-status').getAttribute('data-reason'), 'integrated',
        'deferred branches must not be described as proven merged');
      assert.match(await host.locator('.flow-attention-summary').innerText(), /分支管理/,
        'the focused view must retain an entry point for deferred branches');
      assert.doesNotMatch(await host.locator('.flow-attention-summary').innerText(), /\p{N}/u,
        'the branch-management entry must not reintroduce numeric badges');
      assert.equal(await host.locator('.flow-attention-summary').isVisible(), true);
      assert.equal(await attention.page.locator('#branches').textContent(), '5');

      attention.api.commits.unshift(datedNode(9, [7], 'Synthetic newly observed head with an older commit timestamp', 60));
      attention.api.branches.find(branch => branch.name === names.snoozed).commit.sha = sha(9);
      await refreshAfterCooldown(attention.page);
      await attention.page.waitForFunction(() => document.getElementById('commits').textContent === '9');
      assert.equal(await row(names.snoozed).getAttribute('data-status'), 'active');
      assert.equal(await shown(9).count(), 1,
        'a changed head must wake up even when its commit timestamp is old and its prior head was snoozed');
      assert.equal(await host.getAttribute('data-deferred-count'), '3');
      await focus.uncheck();
      assert.equal(await host.locator('.flow-node').count(), 9, 'all deferred histories remain available outside focus');
      await focus.check();
      assert.equal(await shown(6).count(), 0);
      await attention.page.locator('#branchSearch').fill(names.idle);
      await attention.page.locator('#groups .branch').filter({ hasText: names.idle }).click();
      assert.equal(await focus.isChecked(), true);
      assert.equal(await shown(6).count(), 1, 'an explicit old-branch selection must bypass attention hiding');
      assert.equal(await shown(1).count(), 1);
      await attention.page.locator('#all').click();
      await attention.page.locator('#branchSearch').fill('');
      assert.equal(await shown(6).count(), 0);
      assert.equal(await shown(9).count(), 1);
    } finally {
      await attention.context.close();
    }
  });
  await check('Automatic inactivity adapts to minute cadence, preserves manual choices and ages branches on unchanged refreshes', async () => {
    const adaptive = await fixtureContext(), at = Date.now();
    const timed = (id, parents, minutesAgo) => {
      const result = node(id, parents, 'Synthetic adaptive development');
      result.commit.author.date = result.commit.committer.date = new Date(at - minutesAgo * 60000).toISOString();
      return result;
    };
    adaptive.api.commits = [timed('1', [], 90 * 1440), timed('2', ['1'], 20),
      timed('3', ['2'], 6), timed('4', ['3'], 4), timed('5', ['4'], 2), timed('6', ['5'], 0),
      timed('7', ['2'], 6), timed('8', ['7'], 4), timed('9', ['8'], 2), timed('a', ['9'], 0),
      timed('b', ['1'], 30)];
    adaptive.api.branches = [{ name: 'main', commit: { sha: sha('2') } },
      { name: 'agent/alpha', commit: { sha: sha('6') } }, { name: 'agent/beta', commit: { sha: sha('a') } },
      { name: 'experiment/idle', commit: { sha: sha('b') } }];
    try {
      await adaptive.context.addInitScript(now => { Date.now = () => now; }, at);
      await adaptive.page.goto(base, { waitUntil: 'networkidle' });
      await adaptive.page.locator('#settings').click(); await adaptive.page.locator('#repo').fill(repo);
      await newCredential(adaptive.page, { save: false });
      await adaptive.page.locator('#authForm button[type=submit]').click();
      await adaptive.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await adaptive.page.waitForFunction(() => document.getElementById('commits').textContent === '11');
      await adaptive.page.locator('#pause').click();
      await openBranchAttention(adaptive.page);
      const host = adaptive.page.locator('#flowViewport'), mode = host.locator('select.flow-inactivity-mode');
      const manual = host.locator('select.flow-inactive-minutes');
      assert.equal(await mode.inputValue(), 'auto');
      assert.equal(await host.getAttribute('data-inactive-minutes'), '12');
      assert.equal(await host.getAttribute('data-inactivity-source'), 'cadence');
      assert.equal(await host.getAttribute('data-deferred-count'), '1');
      assert.match(await host.locator('.flow-inactive-policy').innerText(), /12 分钟.*2 个方向/);
      const requests = adaptive.api.requests.length;
      await mode.selectOption('manual'); await manual.selectOption('5');
      assert.equal(await host.getAttribute('data-inactive-minutes'), '5');
      await mode.selectOption('auto');
      assert.equal(await manual.isVisible(), false);
      assert.equal(await host.getAttribute('data-manual-inactive-minutes'), '5');
      assert.equal(await host.getAttribute('data-inactive-minutes'), '12');
      await mode.selectOption('manual');
      assert.equal(await manual.inputValue(), '5');
      await manual.selectOption('60'); await mode.selectOption('auto'); await mode.selectOption('manual');
      assert.equal(await manual.inputValue(), '60');
      await manual.selectOption('5'); await mode.selectOption('auto');
      assert.equal(adaptive.api.requests.length, requests, 'mode and range changes must not request more GitHub data');
      await capture(adaptive.page, 'flow-adaptive-attention.png', 'Synthetic minute-level adaptive branch attention with its observed cadence');
      await adaptive.page.evaluate(now => { Date.now = () => now; }, at + 13 * 60000);
      await adaptive.page.locator('#refresh').click();
      await adaptive.page.waitForFunction(() => document.querySelector('#flowViewport').dataset.deferredCount === '3');
      assert.equal(await host.getAttribute('data-inactive-minutes'), '12', 'the threshold must stay anchored while branch age advances');
      assert.equal(await host.getAttribute('data-manual-inactive-minutes'), '5');
      assert.notEqual(await host.locator('.flow-focus-status').getAttribute('data-reason'), 'integrated');
      await setAutomaticHiding(adaptive.page, false);
      assert.equal(await host.getAttribute('data-deferred-count'), '0');
      await mode.selectOption('manual'); assert.equal(await manual.inputValue(), '5');
    } finally { await adaptive.context.close(); }
  });
  await check('Anonymous demo remembers display switches and the idle period across reloads without storing repository credentials', async () => {
    const preferences = await fixtureContext();
    try {
      await preferences.page.goto(base, { waitUntil: 'networkidle' });
      await preferences.page.locator('#demo').click();
      await preferences.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
      const host = preferences.page.locator('#flowViewport');
      const focus = host.locator('input[aria-label="聚焦当前开发"]');
      const compression = host.locator('input[aria-label="自动收拢历史"]');
      const autoHide = host.locator('input[aria-label="收起闲置分支"]');
      const inactivity = host.locator('select.flow-inactive-minutes');
      await openBranchAttention(preferences.page);
      await host.locator('select.flow-inactivity-mode').selectOption('manual');
      await inactivity.selectOption('15');
      await setAutomaticHiding(preferences.page, false);
      await focus.uncheck();
      await setFlowCompression(preferences.page, false);
      const disabled = { version: 1, compressed: false, focusActive: false, autoHideInactive: false, inactivityMode: 'manual', manualInactiveMinutes: 15 };
      assert.deepEqual(await displayPreferences(preferences.page), disabled,
        'page preference storage must contain only display switches, mode, remembered minutes and its version');
      assert.equal((await savedProfiles(preferences.page)).length, 0);
      assert.equal((await savedCredentials(preferences.page)).length, 0);

      await preferences.page.reload({ waitUntil: 'networkidle' });
      await preferences.page.locator('#demo').click();
      await preferences.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
      await openBranchAttention(preferences.page);
      assert.equal(await focus.isChecked(), false);
      assert.equal(await compression.isChecked(), false);
      assert.equal(await autoHide.isChecked(), false);
      assert.equal(await inactivity.inputValue(), '15');
      assert.deepEqual(await displayPreferences(preferences.page), disabled);

      await focus.check();
      await setFlowCompression(preferences.page, true);
      await setAutomaticHiding(preferences.page, true);
      await inactivity.selectOption('180');
      await host.locator('select.flow-inactivity-mode').selectOption('auto');
      const enabled = { version: 1, compressed: true, focusActive: true, autoHideInactive: true, inactivityMode: 'auto', manualInactiveMinutes: 180 };
      assert.deepEqual(await displayPreferences(preferences.page), enabled);
      await preferences.page.reload({ waitUntil: 'networkidle' });
      await preferences.page.locator('#demo').click();
      await preferences.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
      await openBranchAttention(preferences.page);
      assert.equal(await focus.isChecked(), true);
      assert.equal(await compression.isChecked(), true);
      assert.equal(await autoHide.isChecked(), true);
      assert.equal(await inactivity.inputValue(), '180');
      assert.equal(await host.locator('select.flow-inactivity-mode').inputValue(), 'auto');
      assert.deepEqual(await displayPreferences(preferences.page), enabled);
      assert.equal(preferences.api.requests.length, 0, 'anonymous demo preferences must not trigger GitHub requests');
      assert.equal((await savedProfiles(preferences.page)).length, 0);
      assert.equal((await savedCredentials(preferences.page)).length, 0);
    } finally {
      await preferences.context.close();
    }
  });
  await check('Saved branch attention survives reopening and does not follow a shared Token into another repository', async () => {
    const saved = await fixtureContext();
    const { names } = configureAttentionFixture(saved.api);
    try {
      await saved.page.goto(base, { waitUntil: 'networkidle' });
      await saved.page.locator('#settings').click();
      await saved.page.locator('#repo').fill(repo);
      await newCredential(saved.page, { encrypted: false });
      await saved.page.locator('#authForm button[type=submit]').click();
      await saved.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await saved.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      const credential = (await savedCredentials(saved.page))[0];
      const originalProfileId = (await savedProfiles(saved.page)).find(profile => profile.repo === repo).id;
      await openBranchAttention(saved.page);
      await saved.page.locator('#flowViewport select.flow-inactivity-mode').selectOption('manual');
      await saved.page.locator('#flowViewport select.flow-inactive-minutes').selectOption('15');
      await saved.page.locator('#flowViewport select.flow-inactivity-mode').selectOption('auto');
      await setBranchAttention(saved.page, names.snoozed, 'snooze');
      await saved.page.waitForFunction(({ repository, branch, head }) => {
        const profile = JSON.parse(localStorage.getItem('git-pulse-profiles-v1')).profiles.find(item => item.repo === repository);
        return profile?.settings.flow.branchRules.some(rule => rule.name === branch && rule.mode === 'snooze' && rule.sha === head);
      }, { repository: repo, branch: names.snoozed, head: sha(7) });
      await saved.page.locator('#lock').click();
      await saved.page.locator('#demo').click();
      await saved.page.locator('#flowViewport .flow-node').first().waitFor({ state: 'visible' });
      await openBranchAttention(saved.page);
      await saved.page.locator('#flowViewport select.flow-inactivity-mode').selectOption('manual');
      await saved.page.locator('#flowViewport select.flow-inactive-minutes').selectOption('20160');
      await setAutomaticHiding(saved.page, false);
      await saved.page.locator('#flowViewport input[aria-label="聚焦当前开发"]').uncheck();
      await setFlowCompression(saved.page, false);
      const anonymousDefaults = { version: 1, compressed: false, focusActive: false, autoHideInactive: false, inactivityMode: 'manual', manualInactiveMinutes: 20160 };
      assert.deepEqual(await displayPreferences(saved.page), anonymousDefaults);
      await saved.page.locator('#savedProfiles .saved-profile-open').filter({ hasText: repo }).click();
      await saved.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      await openBranchAttention(saved.page);
      assert.equal(await saved.page.locator('#flowViewport input[aria-label="聚焦当前开发"]').isChecked(), true);
      assert.equal(await saved.page.locator('#flowViewport input[aria-label="自动收拢历史"]').isChecked(), true);
      assert.equal(await saved.page.locator('#flowViewport input[aria-label="收起闲置分支"]').isChecked(), true);
      assert.equal(await saved.page.locator('#flowViewport select.flow-inactive-minutes').inputValue(), '15');
      assert.equal(await saved.page.locator('#flowViewport select.flow-inactivity-mode').inputValue(), 'auto');
      assert.deepEqual(await displayPreferences(saved.page), anonymousDefaults,
        'opening a repository card must use its own settings without replacing the anonymous page defaults');
      assert.equal(await saved.page.locator(`.flow-attention-row[data-branch="${names.snoozed}"]`).getAttribute('data-status'), 'snooze');
      assert.equal(await saved.page.locator(`#flowViewport .flow-node[data-sha="${sha(7)}"]`).count(), 0,
        'a saved current-head snooze must be reapplied after connection reset');

      // Two cards for one repository keep independent presentation choices.
      // Switching must not autosave the reset state over the previous card.
      await saved.page.locator('#addSavedConnection').click();
      await saved.page.locator('#repo').fill(repo);
      await saved.page.locator('#credentialSelect').selectOption(credential.id);
      await saved.page.locator('#authForm button[type=submit]').click();
      await saved.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await saved.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      const alternateProfileId = (await savedProfiles(saved.page)).find(profile => profile.repo === repo && profile.id !== originalProfileId).id;
      await openBranchAttention(saved.page);
      if (await saved.page.locator(`.flow-attention-row[data-branch="${names.snoozed}"]`).getAttribute('data-status') === 'snooze') {
        await setBranchAttention(saved.page, names.snoozed, 'auto');
      }
      await setBranchAttention(saved.page, names.idle, 'pin');
      await saved.page.waitForFunction(({ profileId, branch }) => {
        const profile = JSON.parse(localStorage.getItem('git-pulse-profiles-v1')).profiles.find(item => item.id === profileId);
        return profile?.settings.flow.branchRules.length === 1 && profile.settings.flow.branchRules[0].name === branch
          && profile.settings.flow.branchRules[0].mode === 'pin';
      }, { profileId: alternateProfileId, branch: names.idle });
      await saved.page.locator(`.saved-profile[data-profile-id="${originalProfileId}"] .saved-profile-open`).click();
      await saved.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      assert.equal(await saved.page.locator(`.flow-attention-row[data-branch="${names.snoozed}"]`).getAttribute('data-status'), 'snooze');
      assert.equal(await saved.page.locator(`#flowViewport .flow-node[data-sha="${sha(7)}"]`).count(), 0);
      assert.deepEqual((await savedProfiles(saved.page)).find(profile => profile.id === alternateProfileId).settings.flow.branchRules,
        [{ name: names.idle, mode: 'pin' }]);
      await saved.page.locator(`.saved-profile[data-profile-id="${alternateProfileId}"] .saved-profile-open`).click();
      await saved.page.waitForFunction(() => document.getElementById('commits').textContent === '8');
      assert.equal(await saved.page.locator(`.flow-attention-row[data-branch="${names.idle}"]`).getAttribute('data-status'), 'pinned');
      assert.equal(await saved.page.locator(`#flowViewport .flow-node[data-sha="${sha(6)}"]`).count(), 1);
      assert.deepEqual((await savedProfiles(saved.page)).find(profile => profile.id === originalProfileId).settings.flow.branchRules,
        [{ name: names.snoozed, mode: 'snooze', sha: sha(7) }]);

      const otherRepo = 'fixture/parallel-playground';
      saved.api.repositories.add(otherRepo);
      await saved.page.locator('#addSavedConnection').click();
      await saved.page.locator('#repo').fill(otherRepo);
      await saved.page.locator('#credentialSelect').selectOption(credential.id);
      await saved.page.locator('#remember').check();
      await saved.page.locator('#authForm button[type=submit]').click();
      await saved.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await saved.page.waitForFunction(expected => document.getElementById('repoTitle').textContent === expected
        && document.getElementById('commits').textContent === '8', otherRepo);
      await openBranchAttention(saved.page);
      assert.equal(await saved.page.locator(`.flow-attention-row[data-branch="${names.snoozed}"]`).getAttribute('data-status'), 'active');
      assert.equal(await saved.page.locator(`#flowViewport .flow-node[data-sha="${sha(7)}"]`).count(), 1,
        'a same-named branch in another repository must not inherit the original repository rule');
      assert.equal(await saved.page.locator(`.flow-attention-row[data-branch="${names.idle}"]`).getAttribute('data-status'), 'inactive');
      const profiles = await savedProfiles(saved.page);
      assert.equal(profiles.length, 3);
      assert.deepEqual(profiles.find(profile => profile.repo === otherRepo).settings.flow.branchRules, []);
      assert.deepEqual(profiles.find(profile => profile.id === originalProfileId).settings.flow.branchRules,
        [{ name: names.snoozed, mode: 'snooze', sha: sha(7) }]);
      assert.deepEqual(profiles.find(profile => profile.id === alternateProfileId).settings.flow.branchRules,
        [{ name: names.idle, mode: 'pin' }]);
      assert.equal((await savedCredentials(saved.page)).length, 1);
      assert.ok(profiles.every(profile => profile.credentialId === credential.id));
    } finally {
      await saved.context.close();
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
      assert.equal(await shared.page.locator('#commits').textContent(), '5');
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
      assert.equal(await shared.page.locator('#commits').textContent(), '5',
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
      const otherRepository = { ...sameRepository, repo: 'fixture/another-project', auth: { mode: 'none' },
        flow: { ...sameRepository.flow, branchRules: [{ name: 'only-in-other-project', mode: 'pin' }] } };
      await shared.page.locator('#configText').fill(JSON.stringify(otherRepository));
      await shared.page.locator('#importConfig').click();
      await shared.page.waitForFunction(() => document.getElementById('commits').textContent === '—');
      assert.equal(await shared.page.locator('.commitrow').count(), 0);
      assert.equal(await shared.page.locator('#flowViewport .flow-node').count(), 0);
      assert.doesNotMatch(await shared.page.locator('#flowViewport').textContent(), /<img src=x|Synthetic display update/);
      assert.equal(shared.api.requests.some(request => request.pathname.startsWith('/repos/fixture/another-project') && request.hasAuthorization), false,
        'importing another repository must never send the old token to it');
      await shared.page.locator('#closeConfig').click();
      await shared.page.locator('#shareSettings').click();
      const priorRepositoryShare = JSON.parse(await shared.page.locator('#configText').inputValue());
      assert.equal(priorRepositoryShare.repo, repo);
      assert.equal(priorRepositoryShare.flow.branchRules.some(rule => rule.name === 'only-in-other-project'), false,
        'a pending import for another repository must not contaminate the prior repository sharing settings');
      await shared.page.locator('#closeConfig').click();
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
  await check('Persistent history reopens without commit requests and revalidates saved ETags with 304', async () => {
    const cached = await fixtureContext({ clock: true });
    try {
      await cached.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(cached.page);
      await waitForCachedSnapshot(cached.page);
      assert.equal(historyRequests(cached.api).length, 1, 'one initial mainline response contains every fixture head');
      assert.equal(branchRequests(cached.api).length, 1);
      const snapshot = await cachedSnapshot(cached.page);
      assert.equal(snapshot.nodes.length, 5);
      assert.ok(snapshot.pages.some(([, value]) => value.etag && value.data.length === 3),
        'persistent branch pages must retain their bodies and validators together');
      const stored = await rawRepositoryStorage(cached.page);
      assert.equal(stored.cryptoKeys, 0, 'derived CryptoKeys must remain in the live session');
      assert.equal(stored.encoded.includes(secret), false, 'IndexedDB must not contain the synthetic Token');
      assert.equal(stored.encoded.includes(commits[0].commit.message), false, 'Token-backed repository details must be encrypted at rest');
      assert.equal(stored.encoded.includes(commits[1].commit.message), false);

      const beforeHistory = historyRequests(cached.api).length;
      const beforeBranches = branchRequests(cached.api).length;
      await cached.page.reload({ waitUntil: 'networkidle' });
      assert.equal(await cached.page.locator('#commits').textContent(), '—', 'reload must leave private history locked');
      await reopenFixture(cached.page);
      await cached.page.waitForFunction(() => !document.getElementById('connection').classList.contains('syncing'));
      assert.equal(historyRequests(cached.api).length, beforeHistory, 'reopening the same repository must not download known history');
      assert.equal(branchRequests(cached.api).length, beforeBranches, 'a fresh snapshot should skip an immediate duplicate branch check');
      assert.equal(cached.api.requests.filter(request => request.pathname === `/repos/${repo}`).length, 2,
        'each new connection still validates repository access once');
      assert.equal(await cached.page.locator('#flowViewport .is-arrival').count(), 0,
        'restored history must not be presented as a new arrival');

      const revalidated = cached.page.waitForResponse(response =>
        new URL(response.url()).pathname === `/repos/${repo}/branches` && response.status() === 304);
      await cached.page.clock.fastForward(16000);
      await revalidated;
      await cached.page.waitForFunction(() => !document.getElementById('connection').classList.contains('syncing'));
      const conditional = branchRequests(cached.api).at(-1);
      assert.ok(conditional.ifNoneMatch, 'the validator must survive a full page reload');
      assert.equal(conditional.status, 304);
      assert.equal(branchRequests(cached.api).length, beforeBranches + 1);
      assert.equal(historyRequests(cached.api).length, beforeHistory, 'unchanged branch data must not refetch commits');
      assert.equal(await cached.page.locator('#commits').textContent(), '5');
      await capture(cached.page, 'cache-sync-policy.png', 'Synthetic repository restored from encrypted local history, with the current sync policy and clear-cache control visible');
    } finally { await cached.context.close(); }
  });
  await check('Two tabs share a single branch refresh and receive the same new snapshot without broadcasting repository data', async () => {
    const shared = await fixtureContext({ clock: true });
    let release;
    try {
      await shared.context.addInitScript(() => {
        const NativeBroadcastChannel = window.BroadcastChannel;
        window.__fixtureBroadcasts = [];
        window.BroadcastChannel = class extends NativeBroadcastChannel {
          postMessage(value) {
            window.__fixtureBroadcasts.push(structuredClone(value));
            return super.postMessage(value);
          }
        };
      });
      await shared.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(shared.page);
      await waitForCachedSnapshot(shared.page);
      const second = await shared.newPage();
      await second.goto(base, { waitUntil: 'networkidle' });
      await reopenFixture(second);
      await second.waitForFunction(() => !document.getElementById('connection').classList.contains('syncing'));
      assert.equal(shared.api.requests.filter(request => request.pathname === `/repos/${repo}`).length, 2);
      assert.equal(branchRequests(shared.api).length, 1, 'the second tab may verify access but must reuse fresh branch data');
      assert.equal(historyRequests(shared.api).length, 1, 'both tabs must share the initial history response');
      await shared.page.clock.fastForward(3500);

      shared.api.branches = [{ name: 'main', commit: { sha: sha(6) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } }, { name: 'model-b/disp', commit: { sha: sha(3) } }];
      shared.api.commits = [node(6, [5], 'Synthetic shared refresh head'), ...commits];
      let started;
      const entered = new Promise(resolve => { started = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      shared.api.beforeBranches = async () => { started(); await gate; };
      const beforeBranches = branchRequests(shared.api).length;
      const beforeHistory = historyRequests(shared.api).length;
      await Promise.all([shared.page.locator('#refresh').click(), second.locator('#refresh').click()]);
      let timer;
      try {
        await Promise.race([entered, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('The shared refresh did not issue its branch request')), 10000);
        })]);
      } finally { clearTimeout(timer); }
      release();
      await Promise.all([shared.page, second].map(active =>
        active.waitForFunction(() => document.getElementById('commits').textContent === '6')));
      await waitForCachedSnapshot(shared.page, { count: 6 });
      assert.equal(branchRequests(shared.api).length - beforeBranches, 1, 'simultaneous manual refreshes must send only one branch request');
      assert.equal(historyRequests(shared.api).length - beforeHistory, 1, 'the follower must hydrate the shared result without a second history request');

      const beforeCooldown = shared.api.requests.length;
      await Promise.all([shared.page, second].map(active => active.evaluate(() => document.getElementById('refresh').click())));
      await shared.page.waitForTimeout(100);
      assert.equal(shared.api.requests.length, beforeCooldown, 'another immediate manual refresh must respect the shared cooldown');
      const messages = (await Promise.all([shared.page, second].map(active => active.evaluate(() => window.__fixtureBroadcasts)))).flat();
      assert.ok(messages.length > 0, 'successful shared updates should notify the other tab');
      for (const message of messages) {
        assert.ok(Object.keys(message).every(key => ['namespace', 'revision', 'checkedAt'].includes(key)),
          'cross-tab messages may contain only opaque cache coordination metadata');
        const encoded = JSON.stringify(message);
        for (const privateValue of [secret, repo, commits[0].commit.message, sha(6)]) assert.equal(encoded.includes(privateValue), false);
      }
    } finally { release?.(); await shared.context.close(); }
  });
  await check('Repository snapshots stay isolated by Token and anonymous identity, and delayed cache decryption cannot undo a lock', async () => {
    const isolated = await fixtureContext({ clock: true });
    const alternateToken = 'synthetic-alternate-browser-token-for-local-test-only';
    isolated.api.tokens.add(alternateToken);
    isolated.api.tokens.add('');
    isolated.api.identities.set(alternateToken, {
      branches: [{ name: 'main', commit: { sha: sha(9) } }],
      commits: [node(9, [8], 'Synthetic alternate-identity head'), node(8, [], 'Synthetic alternate-identity root')],
    });
    isolated.api.identities.set('', {
      branches: [{ name: 'main', commit: { sha: sha(7) } }],
      commits: [node(7, [], 'Synthetic public-only history')],
    });
    try {
      await isolated.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(isolated.page);
      await waitForCachedSnapshot(isolated.page);
      assert.equal(await cachedSnapshot(isolated.page, alternateToken), null);
      assert.equal(await cachedSnapshot(isolated.page, ''), null);

      await connectFixture(isolated.page, { tokenValue: alternateToken, save: false, count: 2 });
      await waitForCachedSnapshot(isolated.page, { tokenValue: alternateToken, count: 2 });
      assert.equal((await cachedSnapshot(isolated.page)).nodes.length, 5, 'switching credentials must leave the first identity in its own namespace');
      assert.equal(await isolated.page.getByText(commits[0].commit.message, { exact: false }).count(), 0);
      assert.equal(historyRequests(isolated.api).filter(request => request.credential === 'alternate').length, 1,
        'a different Token must fetch its own authorized history instead of adopting the earlier private snapshot');

      await connectFixture(isolated.page, { tokenValue: '', save: false, count: 1 });
      await waitForCachedSnapshot(isolated.page, { tokenValue: '', count: 1 });
      assert.equal(historyRequests(isolated.api).filter(request => request.credential === 'anonymous').length, 1);
      assert.equal((await cachedSnapshot(isolated.page, alternateToken)).nodes.length, 2);
      assert.equal((await cachedSnapshot(isolated.page, '')).private, false);

      await isolated.page.locator('#lock').click();
      await isolated.page.evaluate(() => {
        const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        window.__releaseFixtureDecrypt = release;
        window.__fixtureDecryptBlocked = false;
        window.__fixtureDecryptFinished = false;
        crypto.subtle.decrypt = async (...args) => {
          window.__fixtureDecryptBlocked = true;
          await gate;
          try { return await decrypt(...args); }
          finally { window.__fixtureDecryptFinished = true; }
        };
      });
      await isolated.page.getByRole('button', { name: `打开仓库 ${repo}`, exact: true }).click();
      await isolated.page.waitForFunction(() => window.__fixtureDecryptBlocked);
      // The pending connection dialog is modal. Cancel it through its visible
      // close action before using the header lock, as a user must do.
      await isolated.page.locator('#closeAuth').click();
      await isolated.page.locator('#authDialog').waitFor({ state: 'hidden' });
      await isolated.page.locator('#lock').click();
      const beforeRelease = isolated.api.requests.length;
      await isolated.page.evaluate(() => window.__releaseFixtureDecrypt());
      await isolated.page.waitForFunction(() => window.__fixtureDecryptFinished);
      await isolated.page.waitForTimeout(100);
      assert.equal(await isolated.page.locator('#commits').textContent(), '—');
      assert.equal(await isolated.page.locator('#flowViewport .flow-node').count(), 0);
      assert.equal(await isolated.page.locator('.commitrow').count(), 0);
      assert.equal(await isolated.page.locator('#token').inputValue(), '');
      assert.equal(await isolated.page.locator('#password').inputValue(), '');
      assert.equal(isolated.api.requests.length, beforeRelease, 'a cache read released after lock must not restart network work');
    } finally {
      await isolated.page.evaluate(() => window.__releaseFixtureDecrypt?.()).catch(() => {});
      await isolated.context.close();
    }
  });
  await check('An updated known head uses a twenty-commit window and animates only the new ref head', async () => {
    const incremental = await fixtureContext({ clock: true });
    try {
      await incremental.page.goto(base, { waitUntil: 'networkidle' });
      await incremental.page.evaluate(() => {
        window.__fixtureArrivals = [];
        document.addEventListener('gitpulse:render', event => window.__fixtureArrivals.push(...event.detail.newCommits));
      });
      await connectFixture(incremental.page);
      await waitForCachedSnapshot(incremental.page);
      assert.deepEqual(await incremental.page.evaluate(() => window.__fixtureArrivals), []);
      await incremental.page.locator('#pause').click();
      await incremental.page.clock.fastForward(3500);
      incremental.api.branches = [{ name: 'main', commit: { sha: sha(6) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } }, { name: 'model-b/disp', commit: { sha: sha(3) } }];
      incremental.api.commits = [node(6, [5], 'Synthetic bounded incremental head'), ...commits];
      const before = historyRequests(incremental.api).length;
      await incremental.page.locator('#refresh').click();
      await incremental.page.waitForFunction(() => document.getElementById('commits').textContent === '6');
      await waitForCachedSnapshot(incremental.page, { count: 6 });
      const requests = historyRequests(incremental.api).slice(before);
      assert.equal(requests.length, 1, 'finding the previous head in the first page must stop the incremental read');
      assert.equal(requests[0].query.sha, sha(6));
      assert.equal(requests[0].query.per_page, '20');
      assert.deepEqual(await incremental.page.evaluate(() => [...new Set(window.__fixtureArrivals)]), [sha(6)],
        'older commits in the API response are historical context, not new arrivals');
    } finally { await incremental.context.close(); }
  });
  await check('A cached head with missing parents keeps an expandable history boundary and backfills without arrival animation', async () => {
    const boundary = await fixtureContext({ clock: true });
    try {
      await boundary.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(boundary.page);
      await waitForCachedSnapshot(boundary.page);
      await boundary.page.locator('#pause').click();
      await boundary.page.evaluate(async ({ repository, tokenValue }) => {
        const { openRepositoryCache } = await import('./cache.js');
        const cache = await openRepositoryCache({ repo: repository, token: tokenValue });
        try {
          const snapshot = await cache.load();
          const heads = new Set(snapshot.refs.map(([, sha]) => sha));
          await cache.save({ ...snapshot, nodes: snapshot.nodes.filter(node => heads.has(node.sha)),
            historyTrimmed: true, updatedAt: Date.now() + 1 });
        } finally { cache.close(); }
      }, { repository: repo, tokenValue: secret });
      await boundary.page.locator('#lock').click();
      const before = historyRequests(boundary.api).length;
      await reopenFixture(boundary.page, repo, 3);
      assert.equal(historyRequests(boundary.api).length, before, 'cached heads must reopen without silently redownloading the full graph');
      await showHistory(boundary.page);
      assert.match(await boundary.page.locator('#graphHint').textContent(), /边界/);
      await boundary.page.evaluate(() => {
        window.__fixtureArrivals = [];
        document.addEventListener('gitpulse:render', event => window.__fixtureArrivals.push(...event.detail.newCommits));
      });
      await boundary.page.locator('#more').click();
      await boundary.page.waitForFunction(() => document.getElementById('commits').textContent === '5');
      await waitForCachedSnapshot(boundary.page);
      const requests = historyRequests(boundary.api).slice(before);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].query.sha, sha(2));
      assert.equal(requests[0].query.per_page, '100');
      assert.deepEqual(await boundary.page.evaluate(() => window.__fixtureArrivals), []);
    } finally { await boundary.context.close(); }
  });
  await check('An established connection retains its graph while offline, stops polling, and catches up once online', async () => {
    const offline = await fixtureContext({ clock: true });
    try {
      await offline.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(offline.page);
      await waitForCachedSnapshot(offline.page);
      const before = offline.api.requests.length;
      await offline.context.setOffline(true);
      await offline.page.waitForFunction(() => navigator.onLine === false);
      await offline.page.clock.fastForward(301000);
      assert.equal(offline.api.requests.length, before, 'offline time must not spend requests on doomed polls');
      assert.equal(await offline.page.locator('#commits').textContent(), '5');
      assert.ok(await offline.page.locator('#flowViewport .flow-node').count() > 0);
      assert.match(await offline.page.locator('#connection').textContent(), /离线|断网|网络/);
      offline.api.branches = [{ name: 'main', commit: { sha: sha(6) } },
        { name: 'model-a/cam', commit: { sha: sha(4) } }, { name: 'model-b/disp', commit: { sha: sha(3) } }];
      offline.api.commits = [node(6, [5], 'Synthetic first head after reconnecting'), ...commits];
      await offline.context.setOffline(false);
      await offline.page.waitForFunction(() => document.getElementById('commits').textContent === '6');
      assert.equal(branchRequests(offline.api).length, 2, 'coming online should check branches once');
      assert.equal(historyRequests(offline.api).length, 2);
    } finally { await offline.context.close(); }
  });
  await check('Clearing persistent history leaves the current graph, repository cards and saved credentials intact', async () => {
    const clearing = await fixtureContext({ clock: true });
    try {
      await clearing.page.goto(base, { waitUntil: 'networkidle' });
      await connectFixture(clearing.page);
      await waitForCachedSnapshot(clearing.page);
      await clearing.page.locator('#pause').click();
      const profiles = await savedProfiles(clearing.page);
      const credentials = await savedCredentials(clearing.page);
      const before = clearing.api.requests.length;
      await clearing.page.locator('#clearCache').click();
      await clearing.page.waitForFunction(async ({ repository, tokenValue }) => {
        const { openRepositoryCache } = await import('./cache.js');
        const cache = await openRepositoryCache({ repo: repository, token: tokenValue });
        try { return await cache.load() === null; } finally { cache.close(); }
      }, { repository: repo, tokenValue: secret });
      assert.equal(await clearing.page.locator('#commits').textContent(), '5', 'clearing disk cache must leave the current in-memory view available');
      assert.deepEqual(await savedProfiles(clearing.page), profiles);
      assert.deepEqual(await savedCredentials(clearing.page), credentials);
      assert.equal(clearing.api.requests.length, before, 'the clear action itself must not fetch history again');
      const feedback = await clearing.page.locator('#syncPolicy').textContent();
      assert.match(feedback, /清除|清空/);
      assert.match(feedback, /内存|当前画面|当前视图/);
      assert.match(feedback, /下次|下一轮|下轮/);
    } finally { await clearing.context.close(); }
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
    assert.equal(await small.page.locator('#detail').isVisible(), false);
    assert.equal(await small.page.locator('#flowViewport input[aria-label="聚焦当前开发"]').isVisible(), true);
    await assertNoFlowCounts(small.page);
    await capture(small.page, 'mobile-flow-demo.png', 'Default mobile current-development view with synthetic data, the inspector closed, and reduced motion');
    const options = await openViewOptions(small.page);
    assert.equal(await options.locator('input[aria-label="缩放"]').isVisible(), true);
    const zoom = await small.page.locator('#flowViewport').getAttribute('data-zoom');
    await options.locator('input[aria-label="缩放"]').press('ArrowRight');
    await small.page.waitForFunction(previous => document.querySelector('#flowViewport')?.dataset.zoom !== previous, zoom);
    await closeFlowPanels(small.page);
    await small.page.locator('#flowViewport .flow-node.is-head').first().click();
    assert.equal(await small.page.locator('#detail').isVisible(), true,
      'a mobile node selection must still expose its actual commit details');
    await small.page.locator('#inspectorToggle').click();
    assert.equal(await small.page.locator('#detail').isVisible(), false);
    await showHistory(small.page);
    await small.page.locator('.commitrow').first().click();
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
