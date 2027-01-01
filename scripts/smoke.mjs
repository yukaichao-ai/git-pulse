import assert from 'node:assert/strict';

// Against a real, already-started container; does not emulate nginx.
const base = new URL(process.env.GIT_PULSE_TEST_URL || 'http://127.0.0.1:8080');
const request = (path, options = {}) => fetch(new URL(path, base), {
  redirect: 'manual', signal: AbortSignal.timeout(3000), ...options,
});

let ready = false;
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const response = await request('/healthz');
    if (response.status === 200 && (await response.text()).trim() === 'ok') {
      ready = true;
      break;
    }
  } catch { /* The container may still be starting. */ }
  await new Promise(resolve => setTimeout(resolve, 500));
}
assert.ok(ready, 'Container must answer /healthz before smoke tests');

const page = await request('/');
assert.equal(page.status, 200);
assert.match(page.headers.get('content-type') || '', /text\/html/);
assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
assert.equal(page.headers.get('x-frame-options'), 'DENY');
assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
assert.equal(page.headers.get('cache-control'), 'no-store');
const policy = page.headers.get('content-security-policy') || '';
assert.match(policy, /connect-src https:\/\/api\.github\.com(?:;|$)/);
assert.match(policy, /script-src 'self'(?:;|$)/);
assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
const document = await page.text();
assert.match(document, /Git Pulse/i);

for (const [path, mime] of [
  ['/app.js', /javascript/], ['/core.js', /javascript/],
  ['/api.js', /javascript/], ['/cache.js', /javascript/], ['/sync.js', /javascript/], ['/motion.js', /javascript/],
  ['/lexical.js', /javascript/], ['/flow.js', /javascript/],
  ['/config.js', /javascript/], ['/profiles.js', /javascript/], ['/connections.js', /javascript/],
  ['/style.css', /text\/css/], ['/flow.css', /text\/css/], ['/connections.css', /text\/css/], ['/favicon.svg', /image\/svg\+xml/],
]) {
  const response = await request(path);
  assert.equal(response.status, 200, path);
  assert.match(response.headers.get('content-type') || '', mime, path);
  assert.ok((await response.text()).trim().length > 0, path);
}

for (const path of ['/missing-route', '/.env', '/test.js', '/lexical.test.js', '/flow.test.js', '/config.test.js', '/profiles.test.js', '/cache.test.js', '/sync.test.js', '/ui-smoke.mjs', '/package.json', '/README.md']) {
  const response = await request(path);
  assert.equal(response.status, 404, `${path} must not be exposed`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
}
const head = await request('/', {method: 'HEAD'});
assert.equal(head.status, 200);
assert.equal(await head.text(), '');
const post = await request('/', {method: 'POST', body: 'synthetic-test'});
assert.equal(post.status, 405);
console.log('Container smoke tests passed: health, fifteen assets, CSP, hidden files, methods.');
