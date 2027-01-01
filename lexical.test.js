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

test('demo-style shared namespaces do not merge the four development directions', () => {
  const nodes = new Map(), refs = new Map();
  let sequence = 1;
  const add = (message, parents = []) => {
    const id = sha(sequence++);
    nodes.set(id, { sha: id, parents, message });
    return id;
  };
  let main = add('建立硬件工程基线');
  const topics = ['cam', 'disp', 'eth', 'power'];
  const titles = ['相机接口布线检查点', '显示链路逃线与偏置', '以太网接口长度约束', '电源去耦布局与回流'];
  for (let round = 1; round <= 5; round++) {
    const heads = topics.map((topic, index) => {
      let head = main;
      for (let step = 1; step <= 3; step++) head = add(`${topic.toUpperCase()} · ${titles[index]} · ${step}/3`, [head]);
      refs.set(`demo/r${round}-${topic}`, head);
      return head;
    });
    main = add(`R${round} · 合并摄像头与显示工作流`, [main, heads[0], heads[1]]);
    main = add(`R${round} · 合并网络与电源工作流`, [main, heads[2], heads[3]]);
  }
  refs.set('main', main);
  refs.set('demo/storage', add('MEM · 存储接口独立评审分支', [main]));
  let result = clusterBranches({ refs, nodes, main: 'main' });
  const directions = topics.map(topic => group(result, `demo/r1-${topic}`));
  assert.equal(new Set(directions.map(item => item.id)).size, 4);
  assert.equal(new Set(directions.map(item => item.color)).size, 4);
  for (const [index, topic] of topics.entries()) {
    assert.equal(directions[index].branches.length, 5);
    assert.match(directions[index].label.toLowerCase(), new RegExp(topic));
    for (let round = 2; round <= 5; round++) assert.equal(result.byBranch.get(`demo/r${round}-${topic}`), directions[index].id);
  }
  assert.equal(result.groups.some(item => item.keywords.includes('demo')), false);
  assert.equal(result.byBranch.get('main'), 'main');
  assert.equal(directions.some(item => item.id === result.byBranch.get('demo/storage')), false);
  const liveMessages = ['CAM · 更新差分布线检查点', 'DISP · 完成显示接口局部逃线', 'ETH · 更新网络接口时序约束', 'POWER · 优化电源去耦布局'];
  for (const [index, topic] of topics.entries()) {
    refs.set(`demo/live-${topic}`, add(liveMessages[index], [main]));
    result = clusterBranches({ refs, nodes, main: 'main', previous: result });
  }
  for (const [index, topic] of topics.entries()) {
    assert.equal(result.byBranch.get(`demo/live-${topic}`), directions[index].id);
    assert.equal(group(result, `demo/live-${topic}`).branches.length, 6);
  }
  assert.equal(result.groups.some(item => item.keywords.includes('live')), false);
  main = add('合并四路评审通过的工程变更', [main, ...topics.map(topic => refs.get(`demo/live-${topic}`))]);
  refs.set('main', main);
  result = clusterBranches({ refs, nodes, main: 'main', previous: result });
  for (const [index, topic] of topics.entries()) {
    const afterMerge = group(result, `demo/live-${topic}`);
    assert.equal(afterMerge.id, directions[index].id);
    assert.equal(afterMerge.color, directions[index].color);
    assert.equal(afterMerge.label, directions[index].label);
    assert.equal(afterMerge.branches.length, 6);
  }
  assert.equal(result.byBranch.get('main'), 'main');
  assert.equal(result.byBranch.size, refs.size);
});

test('arbitrary shared project names are suppressed without a topic dictionary', () => {
  const items = [];
  for (let round = 1; round <= 3; round++) {
    for (const topic of ['billing', 'search', 'storage']) items.push([`harbor/r${round}-${topic}`, `harbor ${topic} component revision ${round}`]);
  }
  for (const topic of ['billing', 'search', 'storage']) items.push([`harbor/canary-${topic}`, `harbor ${topic} component preview`]);
  const result = clusterBranches(fixture(items));
  assert.equal(result.stats.inferredGroups, 3);
  for (const topic of ['billing', 'search', 'storage']) assert.equal(group(result, `harbor/r1-${topic}`).branches.length, 4);
  assert.equal(result.groups.some(item => item.keywords.includes('harbor')), false);
  assert.equal(result.groups.some(item => item.keywords.includes('canary')), false);
});

test('a single shared direction survives when no recurring subtopic distinguishes it', () => {
  const result = clusterBranches(fixture(['login', 'profile', 'navigation', 'settings'].map(name => [`frontend/${name}`, ''])));
  assert.equal(result.stats.inferredGroups, 1);
  assert.equal(group(result, 'frontend/login').branches.length, 4);
  assert.match(group(result, 'frontend/login').label, /frontend/);
});
