import test from 'node:test';import assert from 'node:assert/strict';import {groupOf,validRepo,normalize,ancestry,topo,layout,encryptVault,decryptVault} from './core.js';import {webcrypto} from 'node:crypto';if(!globalThis.crypto)globalThis.crypto=webcrypto;
import { createGitHubClient, listBranches, readCommitWindow, retryDelay, rateMetadata } from './api.js';
test('repo validation and groups',()=>{assert.equal(validRepo('org/board'),'org/board');for(const x of ['https://github.com/a/b','../x','a/..','a/b?token=x','a/b.git'])assert.equal(validRepo(x),null);assert.equal(groupOf('dot/d55-cam'),'cam');assert.equal(groupOf('dot/emmc32-domestic'),'memory');assert.equal(groupOf('main'),'main')});
test('actual merge topology, missing boundary and topological order',()=>{const d='2026-01-01T00:00:00Z',nodes=new Map([['M',{parents:['A','B'],date:d}],['A',{parents:['R'],date:d}],['B',{parents:['R'],date:d}],['R',{parents:['older'],date:d}]]),selected=ancestry(['M'],nodes),o=topo(nodes,selected),g=layout(nodes,o);assert.equal(o[0],'M');assert.equal(o.at(-1),'R');assert.equal(g.edges.length,5);assert.equal(g.edges.filter(x=>x.missing).length,1);assert.ok(g.lanes>=2);for(const e of g.edges.filter(x=>!x.missing))assert.ok(g.positions.get(e.from).row<g.positions.get(e.to).row)});
test('REST commit normalization',()=>{assert.deepEqual(normalize({sha:'a',parents:[{sha:'b'}],commit:{message:'m',author:{name:'n',date:'d'}}}),{sha:'a',parents:['b'],message:'m',author:'n',date:'d'})});
test('encrypted vault round trip and wrong password',async()=>{const value={repo:'org/repo',token:'fake-only-for-test'},pw='long test passphrase';const enc=await encryptVault(value,pw);assert.ok(!enc.includes(value.token));assert.deepEqual(await decryptVault(enc,pw),value);await assert.rejects(decryptVault(enc,'wrong password'));await assert.rejects(encryptVault(value,'short'))});

const sha = n => n.toString(16).padStart(40, '0');
const jsonResponse = (data, { status = 200, headers = {} } = {}) => new Response(status === 304 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

test('pagination includes all 152 branches and reuses each 304 page', async () => {
  const branches = Array.from({ length: 152 }, (_, i) => ({ name: `demo/branch-${i}`, commit: { sha: sha(i + 1) } }));
  let requests = 0;
  const cache = new Map();
  const client = createGitHubClient({ repo: 'fixture/observatory', token: 'synthetic-test-token', fetchImpl: async (url, options) => {
    requests++;
    const page = Number(new URL(url).searchParams.get('page'));
    if (options.headers['If-None-Match']) return jsonResponse(null, { status: 304 });
    return jsonResponse(branches.slice((page - 1) * 100, page * 100), { headers: {
      etag: `"page-${page}"`, link: page === 1 ? '<https://api.github.com/repos/fixture/observatory/branches?per_page=100&page=2>; rel="next"' : '',
    } });
  } });
  const first = await listBranches(client, cache);
  const second = await listBranches(client, cache);
  assert.equal(first.size, 152);
  assert.equal(second.size, 152);
  assert.equal(second.get('demo/branch-151'), sha(152));
  assert.equal(requests, 4);
  assert.equal(cache.size, 2);
});

test('deleted final page is removed from cached branch results', async () => {
  let smaller = false;
  const cache = new Map();
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async url => {
    const page = Number(new URL(url).searchParams.get('page'));
    return jsonResponse([{ name: `branch-${page}`, commit: { sha: sha(page) } }], { headers: {
      link: !smaller && page === 1 ? '<https://api.github.com/repos/fixture/observatory/branches?page=2>; rel="next"' : '',
    } });
  } });
  assert.equal((await listBranches(client, cache)).size, 2);
  smaller = true;
  assert.equal((await listBranches(client, cache)).size, 1);
  assert.equal(cache.size, 1);
});

test('a full 304 page still discovers newly appended branches', async () => {
  let grew = false;
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ name: `branch-${i}`, commit: { sha: sha(i + 1) } }));
  const cache = new Map();
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async (url, options) => {
    const page = Number(new URL(url).searchParams.get('page'));
    if (page === 1 && options.headers['If-None-Match']) return jsonResponse(null, { status: 304 });
    if (page === 1) return jsonResponse(firstPage, { headers: { etag: 'unchanged-body' } });
    return jsonResponse(grew ? [{ name: 'new-branch', commit: { sha: sha(101) } }] : []);
  } });
  assert.equal((await listBranches(client, cache)).size, 100);
  grew = true;
  assert.equal((await listBranches(client, cache)).size, 101);
});

test('incremental history stops after an overlapping twenty-commit page', async () => {
  const calls = [];
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async url => {
    calls.push(new URL(url));
    return jsonResponse(Array.from({ length: 20 }, (_, i) => ({ sha: sha(100 - i) })), {
      headers: { link: '<https://api.github.com/next>; rel="next"' },
    });
  } });
  const result = await readCommitWindow(client, { sha: sha(100), known: new Set([sha(99)]), incremental: true, maxRequests: 3 });
  assert.equal(result.requests, 1);
  assert.equal(result.reachedKnown, true);
  assert.equal(result.commits.length, 20);
  assert.equal(calls[0].searchParams.get('per_page'), '20');
});

test('a burst with no cached anchor observes the explicit catch-up budget', async () => {
  let requests = 0;
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async url => {
    requests++;
    const page = Number(new URL(url).searchParams.get('page'));
    return jsonResponse(Array.from({ length: 20 }, (_, i) => ({ sha: sha(200 - page * 20 - i) })), {
      headers: { link: '<https://api.github.com/next>; rel="next"' },
    });
  } });
  const result = await readCommitWindow(client, { sha: sha(200), known: new Set([sha(1)]), incremental: true, maxRequests: 2 });
  assert.equal(requests, 2);
  assert.equal(result.commits.length, 40);
  assert.equal(result.reachedKnown, false);
  assert.equal(result.incomplete, true);
});

test('a new branch stays a single bounded window rather than paging all history', async () => {
  let requests = 0;
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async url => {
    requests++;
    assert.equal(new URL(url).searchParams.get('per_page'), '35');
    return jsonResponse(Array.from({ length: 35 }, (_, i) => ({ sha: sha(100 - i) })), {
      headers: { link: '<https://api.github.com/next>; rel="next"' },
    });
  } });
  const result = await readCommitWindow(client, { sha: sha(100), maxRequests: 3 });
  assert.equal(requests, 1);
  assert.equal(result.incomplete, true);
});

test('browser client sends only GET to GitHub and never places token in URL', async () => {
  const calls = [];
  const token = 'synthetic-test-token';
  const client = createGitHubClient({ repo: 'fixture/observatory', token, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({ default_branch: 'main' });
  } });
  await client.request();
  assert.equal(calls[0].url, 'https://api.github.com/repos/fixture/observatory');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`);
  assert.ok(!calls[0].url.includes(token));
  await assert.rejects(client.request('https://invalid.example/collect'));
  assert.equal(calls.length, 1);
});

test('anonymous public reads have no Authorization header', async () => {
  const client = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async (_, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return jsonResponse({ private: false });
  } });
  assert.equal((await client.request()).data.private, false);
});

test('404 errors identify the failed operation without disclosing request credentials or API bodies', async () => {
  const token = 'synthetic-token-must-not-appear-in-errors';
  const upstreamDetail = 'synthetic-private-upstream-detail';
  const cases = [
    ['', 'repository', /Repository access.*Public repositories/],
    ['/branches?per_page=100&page=1', 'branches', /无法读取分支.*Repository access.*Contents: Read-only/],
    [`/commits?sha=${sha(1)}&per_page=35`, 'history', /无法读取提交历史.*Repository access.*Contents: Read-only/],
  ];
  for (const [path, scope, expected] of cases) {
    const client = createGitHubClient({ repo: 'fixture/observatory', token, fetchImpl: async () =>
      jsonResponse({ message: upstreamDetail }, { status: 404, headers: { 'x-private-detail': upstreamDetail } }) });
    await assert.rejects(client.request(path), error => {
      assert.equal(error.http, 404);
      assert.equal(error.scope, scope);
      assert.match(error.message, expected);
      const diagnostic = error.message + JSON.stringify(error);
      assert.equal(diagnostic.includes(token), false);
      assert.equal(diagnostic.includes(upstreamDetail), false);
      assert.equal(diagnostic.includes('fixture/observatory'), false);
      assert.equal(diagnostic.includes(path || 'https://api.github.com'), false);
      return true;
    });
  }
});

test('lock during JSON decoding rejects stale data', async () => {
  let current = true;
  let release;
  let decoding;
  const started = new Promise(resolve => { decoding = resolve; });
  const client = createGitHubClient({ repo: 'fixture/observatory', isCurrent: () => current, fetchImpl: async () => ({
    status: 200, ok: true, headers: new Headers(),
    json: () => { decoding(); return new Promise(resolve => { release = resolve; }); },
  }) });
  const request = client.request();
  await started;
  current = false;
  release({ privateData: 'must-not-repopulate-locked-view' });
  await assert.rejects(request, { name: 'AbortError' });
});

test('aborted sessions refuse requests without touching network', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = createGitHubClient({ repo: 'fixture/observatory', signal: controller.signal, fetchImpl: async () => { calls++; return jsonResponse({}); } });
  controller.abort();
  await assert.rejects(client.request(), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('rate reset and Retry-After take precedence over poll interval', async () => {
  const now = 1000000;
  const headers = new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1600', 'retry-after': '90' });
  const metadata = rateMetadata(headers, now);
  assert.equal(metadata.retryAt, 1090000);
  assert.equal(retryDelay({ http: 429, rateLimited: true, ...metadata }, { now, interval: 15000 }), 601000);
  assert.equal(retryDelay({ http: 401 }), Infinity);
  assert.equal(retryDelay({ http: 403, rateLimited: false }), Infinity);
  assert.equal(retryDelay({ http: 404 }), Infinity);
  assert.equal(retryDelay({ http: 503 }, { failures: 3 }), 240000);
});

test('primary limit blocks further network calls until reset', async () => {
  let calls = 0;
  const client = createGitHubClient({ repo: 'fixture/observatory', now: () => 1000000, fetchImpl: async () => {
    calls++;
    return jsonResponse({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1600' } });
  } });
  await assert.rejects(client.request(), error => error.http === 403 && error.rateLimited);
  await assert.rejects(client.request(), error => error.http === 429 && error.retryAt >= 1600000);
  assert.equal(calls, 1);
});

test('secondary rate limits are distinguished from permission failures', async () => {
  const secondary = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async () => jsonResponse({ message: 'You have exceeded a secondary rate limit.' }, { status: 403, headers: { 'x-ratelimit-remaining': '100' } }) });
  await assert.rejects(secondary.request(), error => error.http === 403 && error.rateLimited);
  const permission = createGitHubClient({ repo: 'fixture/observatory', fetchImpl: async () => jsonResponse({ message: 'Resource not accessible by personal access token' }, { status: 403, headers: { 'x-ratelimit-remaining': '100' } }) });
  await assert.rejects(permission.request(), error => error.http === 403 && !error.rateLimited);
});

test('topological rows remain correct when commit clocks disagree', () => {
  const nodes = new Map([
    ['child', { date: '2020-01-01', parents: ['parent'] }],
    ['parent', { date: '2030-01-01', parents: ['root'] }],
    ['root', { date: '2040-01-01', parents: [] }],
  ]);
  assert.deepEqual(topo(nodes, ancestry(['child'], nodes)), ['child', 'parent', 'root']);
  const limited = layout(nodes, ['child', 'parent']);
  assert.deepEqual(limited.edges.find(edge => edge.missing), { from: 'parent', to: 'root', color: '#7894b8', missing: true });
});

test('parallel branch labels cannot invent merge parents', () => {
  const nodes = new Map([
    ['left', { date: '2027-01-01', parents: ['root'] }],
    ['right', { date: '2027-01-01', parents: ['root'] }],
    ['root', { date: '2026-01-01', parents: [] }],
  ]);
  const graph = layout(nodes, topo(nodes, ancestry(['left', 'right'], nodes)));
  assert.equal([...nodes.values()].filter(node => node.parents.length > 1).length, 0);
  assert.deepEqual(new Set(graph.edges.map(edge => `${edge.from}:${edge.to}`)), new Set(['left:root', 'right:root']));
});

test('invalid stored vault envelopes fail closed', async () => {
  await assert.rejects(decryptVault(null, 'not-used'));
  await assert.rejects(decryptVault(JSON.stringify({ v: 2 }), 'not-used'));
  await assert.rejects(decryptVault(JSON.stringify({ v: 1, salt: 'AA==', iv: 'AA==', cipher: 'AA==' }), 'not-used'));
  await assert.rejects(encryptVault({ repo: 'https://invalid.example/x', token: 'synthetic' }, 'long test passphrase'));
});
