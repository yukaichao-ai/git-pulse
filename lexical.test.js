import test from 'node:test';
import assert from 'node:assert/strict';
import { clusterBranches, tokenizeWords } from './lexical.js';

const sha = n => n.toString(16).padStart(40, '0');
function fixture(items, main = 'main') {
  const nodes = new Map([[sha(1), { sha: sha(1), parents: [], message: 'Initial shared repository baseline' }]]);
  const refs = new Map([[main, sha(1)]]);
  items.forEach(([name, subject, parent = sha(1)], index) => {
    const id = sha(index + 2);
    refs.set(name, id);
    nodes.set(id, { sha: id, parents: [parent], message: subject });
  });
  return { refs, nodes, main };
}
const group = (result, name) => result.groups.find(item => item.id === result.byBranch.get(name));

test('tokens remove workflow counters and hashes but retain technical identifiers', () => {
  const words = tokenizeWords('dot/agent/task42/d79 frontendLogin RK3576 typeC CSI0 77 7b5d304fe12ab89');
  assert.ok(words.includes('frontend'));
  assert.ok(words.includes('login'));
  assert.ok(words.includes('rk3576'));
  assert.ok(words.includes('typec'));
  assert.ok(words.includes('csi0'));
  for (const noise of ['dot', 'agent', 'task42', 'd79', '77', '7b5d304fe12ab89']) assert.equal(words.includes(noise), false);
});

test('non-hardware repository directions are inferred from shared vocabulary', () => {
  const input = fixture([
    ['feature/frontend-login', 'Frontend login screen validation'],
    ['feature/frontend-profile', 'Frontend profile screen layout'],
    ['feature/backend-cache', 'Backend cache storage invalidation'],
    ['feature/backend-session', 'Backend session storage persistence'],
    ['feature/payment-invoice', 'Payment invoice settlement accounting'],
    ['feature/payment-refund', 'Payment refund settlement accounting'],
  ]);
  const result = clusterBranches(input);
  assert.equal(result.byBranch.get('feature/frontend-login'), result.byBranch.get('feature/frontend-profile'));
  assert.equal(result.byBranch.get('feature/backend-cache'), result.byBranch.get('feature/backend-session'));
  assert.equal(result.byBranch.get('feature/payment-invoice'), result.byBranch.get('feature/payment-refund'));
  assert.notEqual(result.byBranch.get('feature/frontend-login'), result.byBranch.get('feature/backend-cache'));
  assert.notEqual(result.byBranch.get('feature/frontend-login'), result.byBranch.get('feature/payment-invoice'));
  assert.match(group(result, 'feature/payment-invoice').label, /payment/);
  assert.equal(result.byBranch.get('main'), 'main');
  assert.equal(result.stats.unclassified, 0);
});

test('Chinese branch terms cluster without a preconfigured module dictionary', () => {
  const input = fixture([
    ['dot/支付-账单', '支付账单核对与结算'],
    ['dot/支付-退款', '支付退款与结算记录'],
    ['dot/搜索-索引', '搜索索引构建'],
    ['dot/搜索-排序', '搜索结果排序'],
  ]);
  const result = clusterBranches(input);
  assert.equal(result.byBranch.get('dot/支付-账单'), result.byBranch.get('dot/支付-退款'));
  assert.equal(result.byBranch.get('dot/搜索-索引'), result.byBranch.get('dot/搜索-排序'));
  assert.notEqual(result.byBranch.get('dot/支付-账单'), result.byBranch.get('dot/搜索-索引'));
  assert.match(group(result, 'dot/支付-账单').label, /支付/);
});

test('generic branch names can use distinctive recent commit subjects', () => {
  const input = fixture([
    ['task-01', 'Invoice billing settlement reconciliation'],
    ['task-02', 'Invoice billing settlement validation'],
    ['task-03', 'Texture rendering shader pipeline'],
    ['task-04', 'Texture rendering shader compilation'],
  ]);
  const result = clusterBranches(input);
  assert.equal(result.byBranch.get('task-01'), result.byBranch.get('task-02'));
  assert.equal(result.byBranch.get('task-03'), result.byBranch.get('task-04'));
  assert.notEqual(result.byBranch.get('task-01'), result.byBranch.get('task-03'));
  assert.notEqual(result.byBranch.get('task-01'), 'other');
});

test('shared ancestors and merge boilerplate do not turn unrelated branches into one direction', () => {
  const input = fixture([
    ['feature/frontend-login', 'Frontend login screen validation'],
    ['feature/frontend-profile', 'Frontend profile screen layout'],
    ['feature/database-index', 'Database query index acceleration'],
    ['feature/database-backup', 'Database backup retention policy'],
  ]);
  input.nodes.get(sha(1)).message = 'Payment invoice billing settlement accounting';
  input.nodes.set(sha(90), { sha: sha(90), parents: [sha(1), sha(2)], message: 'Merge pull request frontend login payment invoice' });
  input.refs.set('task-99', sha(90));
  const result = clusterBranches(input);
  assert.notEqual(result.byBranch.get('feature/frontend-login'), result.byBranch.get('feature/database-index'));
  assert.equal(result.byBranch.get('task-99'), 'other');
  assert.equal(result.groups.some(item => item.label.includes('payment')), false);
});

test('custom default branch is kept separate even when its name shares other terms', () => {
  const input = fixture([
    ['release/frontend-login', 'Frontend login screen'],
    ['release/frontend-profile', 'Frontend profile screen'],
  ], 'release/frontend');
  const result = clusterBranches(input);
  assert.equal(result.byBranch.get('release/frontend'), 'main');
  assert.equal(result.groups[0].branches.length, 1);
  assert.notEqual(result.byBranch.get('release/frontend-login'), 'main');
});

test('a shared head subject cannot bridge unrelated branch-name directions', () => {
  const input = fixture([
    ['frontend/login', 'Frontend login validation'],
    ['frontend/profile', 'Frontend profile layout'],
    ['storage/index', 'Storage query index'],
    ['storage/backup', 'Storage backup policy'],
  ]);
  input.nodes.set(sha(99), { sha: sha(99), parents: [sha(1)], message: 'Payment invoice settlement accounting' });
  for (const name of input.refs.keys()) if (name !== 'main') input.refs.set(name, sha(99));
  const result = clusterBranches(input);
  assert.equal(result.byBranch.get('frontend/login'), result.byBranch.get('frontend/profile'));
  assert.equal(result.byBranch.get('storage/index'), result.byBranch.get('storage/backup'));
  assert.notEqual(result.byBranch.get('frontend/login'), result.byBranch.get('storage/index'));
  assert.equal(result.groups.some(item => item.keywords.includes('payment')), false);
});

test('group identities, colors and labels survive reordered refs, new heads and a related branch', () => {
  const input = fixture([
    ['frontend/login', 'Frontend login screen validation'],
    ['frontend/profile', 'Frontend profile screen layout'],
    ['payments/invoice', 'Payment invoice settlement'],
    ['payments/refund', 'Payment refund settlement'],
  ]);
  const first = clusterBranches(input);
  const before = group(first, 'frontend/login');
  const next = { ...input, refs: new Map([...input.refs].reverse()) };
  next.nodes.set(sha(99), { sha: sha(99), parents: [input.refs.get('frontend/login')], message: 'Frontend login error screen' });
  next.refs.set('frontend/login', sha(99));
  next.refs.set('frontend/settings', sha(100));
  next.nodes.set(sha(100), { sha: sha(100), parents: [sha(1)], message: 'Frontend settings screen layout' });
  const updated = clusterBranches({ ...next, previous: first });
  const after = group(updated, 'frontend/login');
  assert.equal(after.id, before.id);
  assert.equal(after.color, before.color);
  assert.equal(after.label, before.label);
  assert.equal(after.id, updated.byBranch.get('frontend/settings'));
  assert.equal(clusterBranches({ ...next, previous: updated }), updated, 'unchanged inputs reuse the result');
});

test('custom stop words and group limit invalidate the cached result', () => {
  const input = fixture([
    ['frontend/login', 'Frontend login validation'],
    ['frontend/profile', 'Frontend profile layout'],
    ['payments/invoice', 'Payment invoice settlement'],
    ['payments/refund', 'Payment refund settlement'],
  ]);
  const first = clusterBranches(input);
  const stopped = clusterBranches({ ...input, previous: first, stopWords: ['FRONTEND'] });
  assert.notEqual(stopped.signature, first.signature);
  assert.equal(stopped.groups.some(item => item.keywords.includes('frontend')), false);
  assert.equal(stopped.groups.some(item => /frontend/i.test(item.label)), false);
  const limited = clusterBranches({ ...input, previous: first, maxGroups: 1 });
  assert.notEqual(limited.signature, first.signature);
  assert.equal(limited.stats.inferredGroups, 1);
  assert.equal(limited.byBranch.size, input.refs.size);
  assert.ok(limited.stats.unclassified > 0);
});

test('unclassified and capped groups preserve every branch exactly once', () => {
  const input = fixture([
    ['task-01', 'Update changes'],
    ['feature/alpha', 'Alpha calibration'],
    ['feature/bravo', 'Bravo geometry'],
    ['feature/charlie', 'Charlie analysis'],
    ['feature/delta', 'Delta spectrum'],
  ]);
  const result = clusterBranches({ ...input, maxGroups: 2 });
  const allNames = result.groups.flatMap(item => item.branches.map(branch => branch.name));
  assert.equal(allNames.length, input.refs.size);
  assert.equal(new Set(allNames).size, input.refs.size);
  assert.deepEqual([...allNames].sort(), [...input.refs.keys()].sort());
  assert.equal(result.byBranch.get('task-01'), 'other');
});

test('malformed or hostile text stays plain and cyclic history is bounded', () => {
  const input = fixture([
    ['feature/<img-onerror=alert(1)>', '<script>window.secret</script>'],
    ['task-01', 'Update changes'],
  ]);
  input.nodes.get(sha(2)).parents = [sha(2)];
  input.refs.set(null, sha(3));
  input.refs.set('bad-ref', null);
  const result = clusterBranches(input);
  assert.equal(result.byBranch.has(null), false);
  assert.equal(result.byBranch.has('bad-ref'), false);
  for (const item of result.groups) {
    assert.equal(/[<>"']/.test(item.label), false);
    assert.ok(/^#[0-9a-f]{6}$/i.test(item.color));
  }
  assert.deepEqual(clusterBranches({ refs: null, nodes: null }).groups, []);
});

test('hundreds of synthetic branch iterations remain vocabulary groups', () => {
  const items = [];
  for (let i = 1; i <= 55; i++) {
    for (const topic of ['billing', 'frontend', 'storage', 'search']) items.push([`agent/d${i}-${topic}`, `${topic} component revision ${i}`]);
  }
  const input = fixture(items);
  const result = clusterBranches(input);
  assert.equal(result.byBranch.size, 221);
  assert.equal(result.stats.inferredGroups, 4);
  for (const topic of ['billing', 'frontend', 'storage', 'search']) {
    assert.equal(group(result, `agent/d1-${topic}`).branches.length, 55);
  }
});
