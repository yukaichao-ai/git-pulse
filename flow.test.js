import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareFlowGraph, layoutFlowGraph, traceFlowAncestors, estimateInactivity } from './flow.js';

const node = (parents, minute = 0) => ({ parents, date: new Date(1800000000000 + minute * 60000).toISOString(), message: 'Synthetic commit' });
const map = entries => new Map(Object.entries(entries));

test('linear history contracts into an exact reversible SHA chain', () => {
  const nodes = map({ r: node([]), a: node(['r']), b: node(['a']), c: node(['b']), h: node(['c']) });
  const refs = map({ main: 'h' });
  const graph = prepareFlowGraph({ nodes, refs });
  assert.deepEqual([...graph.visible].sort(), ['h', 'r']);
  assert.equal(graph.hiddenCount, 3);
  assert.deepEqual(graph.edges[0].path, ['h', 'c', 'b', 'a', 'r']);
  const expanded = prepareFlowGraph({ nodes, refs, expanded: new Set(graph.edges[0].hidden) });
  assert.equal(expanded.visible.size, nodes.size);
  assert.equal(expanded.edges.every(edge => !edge.hidden.length), true);
});

test('junctions and distinct parallel merge paths survive compression', () => {
  const nodes = map({ r: node([]), a: node(['r']), b: node(['a']), x: node(['r']), y: node(['x']), m: node(['b', 'y']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'm' }) });
  assert.deepEqual([...graph.visible].sort(), ['m', 'r']);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.edges.every(edge => edge.from === 'm' && edge.to === 'r'), true);
  assert.notEqual(graph.edges[0].key, graph.edges[1].key);
  assert.deepEqual(graph.edges.map(edge => edge.hidden), [['b', 'a'], ['y', 'x']]);
});

test('uncontained heads, selected commits, and unloaded boundaries are protected', () => {
  const nodes = map({ old: node(['missing']), base: node(['old']), main: node(['base']), a: node(['base']), b: node(['a']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main', feature: 'b' }), selected: 'a' });
  for (const id of ['old', 'base', 'main', 'a', 'b']) assert.ok(graph.visible.has(id));
  assert.equal(graph.edges.find(edge => edge.from === 'old').missing, true);
  assert.equal(graph.missing.has('missing'), true);
  assert.equal(graph.archived.length, 0);
  assert.deepEqual(graph.uncertain, [{ name: 'feature', sha: 'b' }]);
});

test('only a positive ancestry path files a ref under main inclusion', () => {
  const nodes = map({ r: node(['unknown']), a: node(['r']), b: node(['r']), m: node(['a', 'b']), x: node(['other-unknown']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'm', integrated: 'b', unresolved: 'x' }) });
  assert.deepEqual(graph.archived, [{ name: 'integrated', sha: 'b' }]);
  assert.deepEqual(graph.uncertain, [{ name: 'unresolved', sha: 'x' }]);
  assert.equal(graph.mainHistoryComplete, false);
  assert.equal(traceFlowAncestors(['m'], nodes).visited.has('b'), true);
});

test('disabling compression preserves every loaded node and direct parent edge', () => {
  const nodes = map({ r: node([]), a: node(['r']), b: node(['a']), m: node(['b', 'r']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'm' }), compressed: false });
  assert.equal(graph.visible.size, nodes.size);
  assert.equal(graph.hiddenCount, 0);
  assert.equal(graph.edges.length, 4);
  assert.equal(graph.edges.every(edge => edge.hidden.length === 0), true);
});

test('layout uses supplied lexical groups, keeps first-parent spine and finite positions', () => {
  const nodes = map({ r: node([]), a: node(['r']), p: node(['r']), q: node(['p']), m: node(['a', 'q']) });
  const refs = map({ trunk: 'm', 'payments/refund': 'q' });
  const graph = prepareFlowGraph({ nodes, refs, main: 'trunk', compressed: false });
  const groups = [{ id: 'refund-group', label: 'refund · payment', color: '#ddab55' }];
  const world = layoutFlowGraph(graph, { groups, byBranch: map({ 'payments/refund': 'refund-group' }) });
  for (const id of ['r', 'a', 'm']) assert.equal(world.positions.get(id).y, 0);
  assert.equal(world.assignment.get('q'), 'refund-group');
  assert.equal(world.colors.get('q'), '#ddab55');
  for (const value of world.positions.values()) for (const key of ['x', 'y', 'z']) assert.ok(Number.isFinite(value[key]));
  for (const edge of graph.edges) if (!edge.missing) assert.ok(world.levels.get(edge.from) > world.levels.get(edge.to));
});

test('filtered view does not pull in unrelated refs or fabricate their connections', () => {
  const nodes = map({ r: node([]), a: node(['r']), b: node(['r']), x: node([]) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'a', side: 'b', unrelated: 'x' }), filterHeads: ['b'] });
  assert.deepEqual([...graph.included].sort(), ['b', 'r']);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].from, 'b');
  assert.equal(graph.edges[0].to, 'r');
});

test('large views cut explicit window boundaries instead of bypassing junctions', () => {
  const nodes = new Map([['r', node([])]]);
  for (let i = 1; i <= 70; i++) nodes.set('n' + i, node([i === 1 ? 'r' : 'n' + (i - 1)], i));
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'n70' }), compressed: false, maxNodes: 20 });
  assert.equal(graph.visible.size, 20);
  assert.equal(graph.omittedCount, 51);
  assert.ok(graph.visible.has('n70'));
  const cut = graph.edges.find(edge => edge.windowed);
  assert.ok(cut);
  assert.equal(cut.missing, false);
  assert.deepEqual(cut.path, ['n51', 'n50']);
});

test('ref labels sharing a SHA are one vertex, and their strings never become colors', () => {
  const nodes = map({ r: node([]), h: node(['r']) });
  const refs = map({ main: 'h', '<img src=x>': 'h' });
  const graph = prepareFlowGraph({ nodes, refs });
  assert.equal(graph.refNames.get('h').length, 2);
  assert.equal(graph.visible.size, 2);
  const world = layoutFlowGraph(graph, { groups: [{ id: 'bad', color: 'url(https://untrusted.invalid/)' }], byBranch: map({ '<img src=x>': 'bad' }) });
  assert.equal([...world.colors.values()].some(color => color.includes('url(')), false);
});

test('current development starts at the oldest active connection and hides only the proven prefix', () => {
  const nodes = map({ r1: node([]), r2: node(['r1']), r3: node(['r2']), r4: node(['r3']), r5: node(['r4']),
    r6: node(['r5']), r7: node(['r6']), storage1: node(['r5']), storage2: node(['storage1']) });
  const refs = map({ main: 'r7', 'storage/long-running': 'storage2', integrated: 'r4' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.deepEqual([...graph.included].sort(), ['r5', 'r6', 'r7', 'storage1', 'storage2']);
  assert.deepEqual([...graph.focusHidden].sort(), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual([...graph.focusConnections], ['r5']);
  assert.equal(graph.focusHiddenCount, 4);
  assert.equal(graph.focusReason, 'active');
  const cut = graph.edges.find(edge => edge.from === 'r5');
  assert.deepEqual(cut.path, ['r5', 'r4']);
  assert.equal(cut.focusHidden, true);
  assert.equal(cut.missing, false);
  assert.equal(cut.windowed, false);
  assert.equal(graph.missing.size, 0);
  const restored = prepareFlowGraph({ nodes, refs, focusActive: false, compressed: false });
  assert.equal(restored.visible.size, nodes.size);
  assert.equal(restored.focusHiddenCount, 0);
  assert.equal(restored.edges.some(edge => edge.focusHidden), false);
});

test('merging one branch advances the active window without old selection or expansion pinning it', () => {
  const nodes = map({ r: node([]), a: node(['r']), b: node(['a']), c: node(['b']), main: node(['c']),
    oldFeature: node(['a']), currentFeature: node(['c']) });
  const refs = map({ main: 'main', old: 'oldFeature', current: 'currentFeature' });
  const before = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.ok(before.included.has('a'));
  nodes.set('mergeOld', node(['main', 'oldFeature'])); refs.set('main', 'mergeOld');
  const after = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false,
    selected: 'a', expanded: new Set(['r', 'a', 'oldFeature']) });
  assert.deepEqual([...after.included].sort(), ['c', 'currentFeature', 'main', 'mergeOld']);
  assert.equal(after.focusHidden.has('oldFeature'), true);
  assert.equal(after.selected, 'mergeOld');
  assert.deepEqual([...after.focusConnections], ['c']);
  const oldPath = after.edges.find(edge => edge.from === 'mergeOld' && edge.to === 'oldFeature');
  assert.equal(oldPath, undefined, 'a retired merge arm does not become a dangling history stub');
});

test('when every branch head is included only the current main head remains', () => {
  const nodes = map({ r: node([]), a: node(['r']), side: node(['r']), merged: node(['a', 'side']) });
  const refs = map({ main: 'merged', feature: 'side' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, selected: 'r' });
  assert.deepEqual([...graph.visible], ['merged']);
  assert.equal(graph.selected, 'merged');
  assert.equal(graph.activeHeads.size, 0);
  assert.equal(graph.focusReason, 'integrated');
  assert.equal(graph.focusHiddenCount, 3);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].to, 'a', 'only the first-parent history entrance remains');
  assert.ok(graph.edges.every(edge => edge.focusHidden && !edge.missing && !edge.windowed));
  const world = layoutFlowGraph(graph);
  assert.equal(world.positions.get('merged').x, 0);
});

test('an active branch from a previously merged side line retains that side contact to current main', () => {
  const nodes = map({ r: node([]), main1: node(['r']), side1: node(['r']), side2: node(['side1']),
    merged: node(['main1', 'side2']), main2: node(['merged']), active1: node(['side1']), active2: node(['active1']) });
  const refs = map({ main: 'main2', mergedSide: 'side2', extension: 'active2' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.deepEqual([...graph.included].sort(), ['active1', 'active2', 'main2', 'merged', 'side1', 'side2']);
  assert.deepEqual([...graph.focusConnections], ['side1']);
  for (const [child, parent] of [['main2', 'merged'], ['merged', 'side2'], ['side2', 'side1'], ['active1', 'side1']]) {
    assert.ok(graph.edges.some(edge => edge.from === child && edge.to === parent && !edge.focusHidden && !edge.missing));
  }
  assert.equal(graph.edges.find(edge => edge.from === 'merged' && edge.to === 'main1').focusHidden, true);
});

test('crisscross contacts retain every real connection rather than a single latest merge base', () => {
  const nodes = map({ r: node([]), left: node(['r']), right: node(['r']), mainMerge: node(['left', 'right']),
    mainHead: node(['mainMerge']), activeMerge: node(['right', 'left']), activeHead: node(['activeMerge']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'mainHead', active: 'activeHead' }), focusActive: true, compressed: false });
  assert.deepEqual([...graph.focusConnections].sort(), ['left', 'right']);
  assert.equal(graph.focusHiddenCount, 1);
  for (const child of ['mainMerge', 'activeMerge']) for (const parent of ['left', 'right']) {
    assert.ok(graph.edges.some(edge => edge.from === child && edge.to === parent && !edge.focusHidden));
  }
  assert.ok(graph.edges.filter(edge => edge.to === 'r').every(edge => edge.focusHidden && !edge.missing));
});

test('unknown or disconnected active ancestry preserves its paths and distinct missing boundaries', () => {
  const nodes = map({ r: node([]), base: node(['r']), main: node(['base']), active: node(['base', 'unknown']), unrelated: node([]) });
  const refs = map({ main: 'main', active: 'active' });
  const unknown = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.equal(unknown.focusReason, 'uncertain');
  assert.equal(unknown.focusApplied, true);
  assert.ok(unknown.included.has('main'));
  assert.ok(unknown.included.has('base'));
  assert.ok(unknown.included.has('active'));
  assert.equal(unknown.edges.find(edge => edge.to === 'unknown').missing, true);
  assert.equal(unknown.edges.find(edge => edge.to === 'unknown').focusHidden, false);
  nodes.set('active', node(['base'])); refs.set('unrelated', 'unrelated');
  const disconnected = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.equal(disconnected.focusReason, 'uncertain');
  assert.ok(disconnected.included.has('unrelated'));
  assert.ok(disconnected.included.has('main'));
  refs.set('unloadedHead', 'unloaded');
  const unloaded = prepareFlowGraph({ nodes, refs, focusActive: true });
  assert.ok(unloaded.activeHeads.has('unloaded'));
  assert.ok(unloaded.missing.has('unloaded'));
  assert.equal(unloaded.archived.some(branch => branch.sha === 'unloaded'), false);
});

test('an explicit merged-branch filter bypasses focus without including unrelated history', () => {
  const nodes = map({ r: node([]), a: node(['r']), oldSide: node(['r']), merged: node(['a', 'oldSide']),
    main: node(['merged']), unrelated: node([]) });
  const refs = map({ main: 'main', integrated: 'oldSide', unrelated: 'unrelated' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, filterHeads: ['oldSide'], selected: 'oldSide', compressed: false });
  assert.deepEqual([...graph.visible].sort(), ['oldSide', 'r']);
  assert.equal(graph.selected, 'oldSide');
  assert.equal(graph.focusReason, 'filtered');
  assert.equal(graph.focusApplied, false);
  assert.equal(graph.focusHiddenCount, 0);
  assert.equal(graph.edges.some(edge => edge.focusHidden), false);
});

test('incomplete older main history never hides an unproven branch and keeps known focus cuts honest', () => {
  const nodes = map({ old: node(['missingOld']), contact: node(['old']), main: node(['contact']), active: node(['contact']) });
  const refs = map({ main: 'main', active: 'active' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.equal(graph.mainHistoryComplete, false);
  assert.ok(graph.included.has('active'));
  assert.deepEqual(graph.archived, []);
  assert.equal(graph.focusHidden.has('old'), true);
  assert.equal(graph.edges.find(edge => edge.from === 'contact').focusHidden, true);
  assert.equal(graph.edges.find(edge => edge.from === 'contact').missing, false);
  assert.equal(graph.missing.has('missingOld'), false);
  const restored = prepareFlowGraph({ nodes, refs, focusActive: false });
  assert.ok(restored.missing.has('missingOld'));
});

const attentionNow = Date.UTC(2027, 0, 1, 12);
const attentionNode = (parents, daysAgo = 0) => ({ parents, date: new Date(attentionNow - daysAgo * 86400000).toISOString(), message: 'Synthetic attention commit' });

function cadenceFixture(directions = []) {
  const nodes = map({ root: attentionNode([], 90) }), refs = map({ main: 'root' });
  for (const [name, intervalMinutes, count = 8] of directions) {
    let parent = 'root';
    for (let index = 0; index < count; index++) {
      const sha = `${name}-${index}`;
      nodes.set(sha, { parents: [parent], date: new Date(attentionNow - (count - 1 - index) * intervalMinutes * 60000).toISOString() });
      parent = sha;
    }
    refs.set(name, parent);
  }
  return { nodes, refs, now: attentionNow };
}

test('automatic inactivity follows independent minute-level work and stays within its bounds', () => {
  const fixture = cadenceFixture([['one', 1], ['two', 2]]);
  const policy = estimateInactivity(fixture);
  assert.equal(policy.minutes, 12);
  assert.equal(policy.method, 'cadence');
  assert.equal(policy.streamCount, 2);
  assert.equal(policy.sampleCount, 14);
  assert.equal(estimateInactivity(cadenceFixture([['one', 1 / 60], ['two', 1 / 60]])).minutes, 5);
  assert.equal(estimateInactivity(cadenceFixture([['one', 6 * 1440, 5], ['two', 6 * 1440, 5]])).minutes, 43200);
});

test('a flooding branch, head aliases, nested tips and integrated refs cannot outvote a slower direction', () => {
  const fixture = cadenceFixture([['flood', 1 / 60, 1000], ['normal', 120, 7]]);
  for (let index = 0; index < 100; index++) fixture.refs.set(`alias-${index}`, fixture.refs.get('flood'));
  fixture.refs.set('nested-tip', 'flood-998');
  fixture.refs.set('distant-snapshot', 'flood-100');
  fixture.refs.set('integrated-alias', 'root');
  const policy = estimateInactivity(fixture);
  assert.equal(policy.streamCount, 2);
  assert.equal(policy.minutes, 720);
  assert.equal(policy.sampleCount, 63 + 6, 'one direction has a bounded sample regardless of its volume');
  fixture.refs.delete('normal');
  const single = estimateInactivity(fixture);
  assert.equal(single.streamCount, 1);
  assert.equal(single.minutes, 360, 'a distant ancestor ref must not turn one flooding direction into two');
});

test('same-second batches, merge commits and shared ancestors do not manufacture cadence evidence', () => {
  const fixture = cadenceFixture([['one', 2], ['two', 2]]);
  for (const direction of ['one', 'two']) {
    let parent = fixture.refs.get(direction);
    for (let index = 0; index < 40; index++) {
      const sha = `${direction}-batch-${index}`;
      fixture.nodes.set(sha, { parents: [parent], date: new Date(attentionNow - index % 2 * 100).toISOString() });
      parent = sha;
    }
    fixture.nodes.set(`${direction}-merge`, { parents: [parent, 'root'], date: new Date(attentionNow).toISOString() });
    fixture.refs.set(direction, `${direction}-merge`);
  }
  const policy = estimateInactivity(fixture);
  assert.equal(policy.minutes, 12);
  assert.equal(policy.streamCount, 2);
  const shared = cadenceFixture([['shared', 1, 12]]);
  const head = shared.refs.get('shared'); shared.refs.delete('shared');
  for (const name of ['fork-a', 'fork-b']) {
    shared.nodes.set(name, { parents: [head], date: new Date(attentionNow).toISOString() }); shared.refs.set(name, name);
  }
  assert.equal(estimateInactivity(shared).streamCount, 0, 'shared ancestry is not two independent samples');
  assert.equal(estimateInactivity(shared).minutes, 360);
});

test('a common stem beyond a busy sampling window cannot overwhelm a slower branch cadence', () => {
  const fixture = cadenceFixture([['stem', 1 / 60, 400]]);
  const base = fixture.refs.get('stem'); fixture.refs.delete('stem');
  for (const [sha, item] of fixture.nodes) if (sha.startsWith('stem-')) item.date = new Date(Date.parse(item.date) - 2 * 60 * 60000).toISOString();
  for (const [name, count, spacing] of [['fast', 1000, 1 / 60], ['slow', 4, 30]]) {
    let parent = base;
    for (let index = 0; index < count; index++) {
      const sha = `${name}-${index}`;
      fixture.nodes.set(sha, { parents: [parent], date: new Date(attentionNow - (count - index) * spacing * 60000).toISOString() });
      parent = sha;
    }
    fixture.refs.set(name, parent);
  }
  const policy = estimateInactivity(fixture);
  assert.equal(policy.streamCount, 2);
  assert.equal(policy.minutes, 180);
});

test('invalid and future dates stay out of estimates and cannot silently enter an unchanged sample', () => {
  const fixture = cadenceFixture([['one', 2], ['two', 2]]);
  fixture.nodes.set('invalid', { parents: [fixture.refs.get('one')], date: 'not-a-date' }); fixture.refs.set('one', 'invalid');
  fixture.nodes.set('future', { parents: [fixture.refs.get('two')], date: new Date(attentionNow + 86400000).toISOString() }); fixture.refs.set('two', 'future');
  const policy = estimateInactivity(fixture);
  assert.equal(policy.minutes, 12);
  assert.equal(policy.sampleCount, 14);
  const later = estimateInactivity({ ...fixture, now: attentionNow + 45 * 86400000, previous: policy });
  assert.equal(later, policy, 'unchanged data must reuse its anchored sample, even after a future timestamp passes');
  const graph = prepareFlowGraph({ ...fixture, focusActive: true, inactivityMode: 'auto', inactivityPolicy: policy });
  assert.equal(graph.deferredCount, 0);
  assert.ok(graph.branchAttention.every(item => item.status === 'unknown'));
});

test('sparse data and only one busy direction retain a conservative fallback', () => {
  for (const count of [0, 1, 2, 3]) {
    const policy = estimateInactivity(cadenceFixture(count ? [['short', 1, count]] : []));
    assert.equal(policy.method, 'sparse'); assert.equal(policy.minutes, 360);
  }
  const busy = estimateInactivity(cadenceFixture([['only-busy-direction', 1, 100]]));
  assert.equal(busy.streamCount, 1); assert.equal(busy.minutes, 360);
  const slow = estimateInactivity(cadenceFixture([['slow', 360, 8]]));
  assert.equal(slow.minutes, 2160, 'sparse data must not shorten a slower observed rhythm');
});

test('short-lived multi-agent branches retain minute cadence after they merge', () => {
  const nodes = map({ root: attentionNode([], 1) });
  let main = 'root';
  for (let round = 0; round < 6; round++) {
    let head = main;
    for (let index = 0; index < 1 + round % 3; index++) {
      const sha = `work-${round}-${index}`;
      nodes.set(sha, { parents: [head], date: new Date(attentionNow - (20 - round * 3 - index) * 60000).toISOString() });
      head = sha;
    }
    const merge = `merge-${round}`;
    nodes.set(merge, { parents: [main, head], date: new Date(attentionNow - (17 - round * 3) * 60000).toISOString() });
    main = merge;
  }
  const refs = map({ main }), policy = estimateInactivity({ nodes, refs, now: attentionNow });
  assert.equal(policy.method, 'cadence');
  assert.ok(policy.minutes < 60, 'one-to-three-commit development branches must not stay at the sparse fallback after merging');
  assert.equal(policy.streamCount, 4);
  assert.equal(policy.minutes, 6);
  assert.equal(prepareFlowGraph({ nodes, refs, inactivityMode: 'auto', now: attentionNow }).archived.length, 0);
});

test('independent one-commit merged paths establish cadence without counting repeated merges of one branch', () => {
  const nodes = map({ root: attentionNode([], 1) });
  let main = 'root';
  for (let index = 0; index < 6; index++) {
    const head = `short-${index}`, merge = `merge-${index}`;
    nodes.set(head, { parents: [main], date: new Date(attentionNow - (12 - index * 2) * 60000).toISOString() });
    nodes.set(merge, { parents: [main, head], date: new Date(attentionNow).toISOString() });
    main = merge;
  }
  const policy = estimateInactivity({ nodes, refs: map({ main }), now: attentionNow });
  assert.equal(policy.method, 'cadence'); assert.equal(policy.minutes, 12);
  assert.equal(policy.shortDirectionCount, 6);
  nodes.set('older-main', attentionNode(['root'], 6));
  nodes.set('previous-main', attentionNode(['older-main'], 2));
  nodes.get('merge-0').parents[0] = 'previous-main';
  nodes.get('short-0').parents[0] = 'previous-main';
  const withOldMain = estimateInactivity({ nodes, refs: map({ main }), now: attentionNow });
  assert.equal(withOldMain.minutes, 12, 'one older mainline interval must not outvote six independent recent short directions');
  nodes.set('old-side-base', attentionNode(['root'], 8));
  nodes.set('old-side-head', attentionNode(['old-side-base'], 4));
  nodes.get('previous-main').parents.push('old-side-head');
  assert.equal(estimateInactivity({ nodes, refs: map({ main }), now: attentionNow }).minutes, 12,
    'one older integrated direction must not outweigh recent independent short development');
  const continuing = cadenceFixture([['long', 1, 1000]]);
  let previousMain = 'root';
  for (let index = 0; index < 4; index++) {
    const merge = `continuing-merge-${index}`;
    continuing.nodes.set(merge, { parents: [previousMain, `long-${100 + 290 * index}`], date: new Date(attentionNow).toISOString() });
    previousMain = merge;
  }
  continuing.refs.set('main', previousMain);
  assert.equal(estimateInactivity(continuing).streamCount, 1);
  assert.equal(estimateInactivity(continuing).minutes, 360);
});

test('a stopped repository keeps the threshold while branch age continues to advance', () => {
  const fixture = cadenceFixture([['one', 2], ['two', 2]]), policy = estimateInactivity(fixture);
  const render = now => prepareFlowGraph({ ...fixture, now, focusActive: true, inactivityMode: 'auto', inactivityPolicy: policy });
  assert.equal(render(attentionNow).deferredCount, 0);
  assert.equal(render(attentionNow + 12 * 60000).deferredCount, 2);
  for (const days of [1, 20, 90]) {
    assert.equal(estimateInactivity({ ...fixture, now: attentionNow + days * 86400000 }).minutes, 12);
    const graph = render(attentionNow + days * 86400000);
    assert.equal(graph.inactivityPolicy.minutes, 12); assert.equal(graph.deferredCount, 2);
    assert.equal(graph.archived.length, 0); assert.equal(graph.focusReason, 'deferred');
  }
});

test('minute-level manual deadlines retain pin, snooze, unknown dates and observed head-change grace', () => {
  const nodes = map({ root: attentionNode([], 90), main: attentionNode(['root']), idle: attentionNode(['root'], 1),
    pinned: attentionNode(['root'], 90), paused: attentionNode(['root']), future: attentionNode(['root'], -1) });
  const refs = map({ main: 'main', idle: 'idle', pinned: 'pinned', paused: 'paused', future: 'future' });
  const input = { nodes, refs, now: attentionNow, focusActive: true, inactivityMode: 'manual', manualInactiveMinutes: 5,
    branchRules: [{ name: 'pinned', mode: 'pin' }, { name: 'paused', mode: 'snooze', sha: 'paused' }],
    observedActivity: new Map([['idle', { sha: 'idle', at: attentionNow }]]) };
  assert.deepEqual(prepareFlowGraph(input).deferredBranches.map(item => item.name), ['paused']);
  assert.deepEqual(prepareFlowGraph({ ...input, now: attentionNow + 5 * 60000 }).deferredBranches.map(item => item.name), ['idle', 'paused']);
  assert.deepEqual(prepareFlowGraph({ ...input, autoHideInactive: false, now: attentionNow + 5 * 60000 }).deferredBranches.map(item => item.name), ['paused']);
});

test('inactive branches stop anchoring old history while followed branches keep their real paths', () => {
  const nodes = map({ r: attentionNode([], 60), a: attentionNode(['r'], 50), b: attentionNode(['a'], 20),
    main: attentionNode(['b']), old: attentionNode(['r'], 30), active: attentionNode(['b'], 1) });
  const refs = map({ main: 'main', old: 'old', current: 'active' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow, compressed: false });
  assert.deepEqual([...graph.included].sort(), ['active', 'b', 'main']);
  assert.deepEqual(graph.deferredBranches, [{ name: 'old', sha: 'old', reason: 'inactive' }]);
  assert.deepEqual([...graph.activeHeads], ['active']);
  assert.equal(graph.archived.length, 0);
  assert.equal(graph.edges.find(edge => edge.from === 'active').to, 'b');
  assert.equal(graph.edges.find(edge => edge.from === 'b').focusHidden, true);
  const pinned = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow,
    branchRules: [{ name: 'old', mode: 'pin' }], compressed: false });
  assert.ok(pinned.included.has('r') && pinned.included.has('old'));
  assert.equal(pinned.deferredCount, 0);
  const compatibleDefault = prepareFlowGraph({ nodes, refs, focusActive: true, now: attentionNow });
  assert.equal(compatibleDefault.inactiveDays, 0);
  assert.ok(compatibleDefault.included.has('old'));
});

test('all deferred branches leave a main-only view without claiming those branches were merged', () => {
  const nodes = map({ r: attentionNode([], 50), main: attentionNode(['r']), old: attentionNode(['r'], 30), fresh: attentionNode(['r']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main', old: 'old', fresh: 'fresh' }), focusActive: true,
    inactiveDays: 7, now: attentionNow, branchRules: [{ name: 'fresh', mode: 'snooze', sha: 'fresh' }], selected: 'old' });
  assert.deepEqual([...graph.visible], ['main']);
  assert.equal(graph.selected, 'main');
  assert.equal(graph.focusReason, 'deferred');
  assert.equal(graph.activeHeads.size, 0);
  assert.equal(graph.deferredCount, 2);
  assert.deepEqual(graph.archived, []);
  assert.deepEqual(graph.deferredBranches.map(item => item.reason).sort(), ['inactive', 'snooze']);
});

test('a shared head remains when any one of its branch names is followed', () => {
  const nodes = map({ r: attentionNode([], 50), base: attentionNode(['r'], 40), main: attentionNode(['base']), shared: attentionNode(['base'], 30) });
  const refs = map({ main: 'main', quietAlias: 'shared', importantAlias: 'shared' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow,
    branchRules: [{ name: 'quietAlias', mode: 'snooze', sha: 'shared' }, { name: 'importantAlias', mode: 'pin' }] });
  assert.ok(graph.visible.has('shared'));
  assert.deepEqual([...graph.activeHeads], ['shared']);
  assert.deepEqual(graph.deferredBranches, [{ name: 'quietAlias', sha: 'shared', reason: 'snooze' }]);
  assert.deepEqual(graph.refNames.get('shared'), ['importantAlias']);
  assert.equal(graph.archived.length, 0);
});

test('unknown heads and invalid dates stay followed unless explicitly snoozed', () => {
  const nodes = map({ r: attentionNode([], 50), main: attentionNode(['r']), invalid: { parents: ['r'], date: 'not-a-date' } });
  const refs = map({ main: 'main', unloaded: 'unknown', invalid: 'invalid' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 1, now: attentionNow });
  assert.equal(graph.deferredCount, 0);
  assert.ok(graph.activeHeads.has('unknown') && graph.activeHeads.has('invalid'));
  assert.ok(graph.missing.has('unknown'));
  assert.equal(graph.focusReason, 'uncertain');
  const paused = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 1, now: attentionNow,
    branchRules: [{ name: 'unloaded', mode: 'snooze', sha: 'unknown' }, { name: 'invalid', mode: 'snooze', sha: 'invalid' }] });
  assert.deepEqual([...paused.visible], ['main']);
  assert.equal(paused.deferredCount, 2);
  assert.equal(paused.focusReason, 'deferred');
  assert.equal(paused.missing.has('unknown'), false);
  assert.equal(paused.archived.length, 0);
});

test('a changed head wakes from snooze even with an old date and observed activity keeps it awake', () => {
  const nodes = map({ r: attentionNode([], 60), main: attentionNode(['r']), previous: attentionNode(['r'], 40), next: attentionNode(['r'], 30) });
  const refs = map({ main: 'main', dormant: 'next' });
  const wake = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow,
    branchRules: [{ name: 'dormant', mode: 'snooze', sha: 'previous' }] });
  assert.ok(wake.visible.has('next'));
  assert.equal(wake.deferredCount, 0);
  const observed = new Map([['dormant', { sha: 'next', at: attentionNow }]]);
  const resumed = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow + 86400000,
    branchRules: [], observedActivity: observed });
  assert.ok(resumed.visible.has('next'));
  assert.equal(resumed.deferredCount, 0);
  const expired = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow + 8 * 86400000,
    observedActivity: observed });
  assert.equal(expired.deferredCount, 1);
  const wrongHead = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow,
    observedActivity: new Map([['dormant', { sha: 'previous', at: attentionNow }]]) });
  assert.equal(wrongHead.deferredCount, 1);
});

test('uncertain branches keep their own boundaries without restoring snoozed branch ancestry', () => {
  const nodes = map({ r: attentionNode([], 60), base: attentionNode(['r'], 30), main: attentionNode(['base']),
    unknownPath: attentionNode(['missing']), quietBase: attentionNode(['r'], 20), quietHead: attentionNode(['quietBase'], 10) });
  const refs = map({ main: 'main', exploring: 'unknownPath', quiet: 'quietHead' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, now: attentionNow, inactiveDays: 0,
    branchRules: [{ name: 'quiet', mode: 'snooze', sha: 'quietHead' }], selected: 'quietHead', compressed: false });
  assert.equal(graph.focusReason, 'uncertain');
  assert.ok(graph.included.has('main'));
  assert.ok(graph.included.has('unknownPath'));
  assert.equal(graph.included.has('quietBase'), false);
  assert.equal(graph.included.has('quietHead'), false);
  assert.ok(graph.missing.has('missing'));
  assert.equal(graph.selected, 'main');
  assert.equal(graph.deferredCount, 1);
});

test('explicit branch filters and full-history mode bypass both idle and manual branch deferral', () => {
  const nodes = map({ r: attentionNode([], 60), main: attentionNode(['r']), quiet: attentionNode(['r'], 30) });
  const refs = map({ main: 'main', quiet: 'quiet' }), branchRules = [{ name: 'quiet', mode: 'snooze', sha: 'quiet' }];
  const filtered = prepareFlowGraph({ nodes, refs, focusActive: true, inactiveDays: 7, now: attentionNow, branchRules,
    filterHeads: ['quiet'], selected: 'quiet', compressed: false });
  assert.deepEqual([...filtered.visible].sort(), ['quiet', 'r']);
  assert.equal(filtered.focusReason, 'filtered');
  assert.equal(filtered.deferredCount, 0);
  const full = prepareFlowGraph({ nodes, refs, focusActive: false, inactiveDays: 7, now: attentionNow, branchRules, compressed: false });
  assert.equal(full.visible.size, nodes.size);
  assert.equal(full.deferredCount, 0);
  assert.equal(full.focusReason, 'off');
  assert.deepEqual(full.refNames.get('quiet'), ['quiet']);
});

test('the main branch never enters attention controls or accepts a snooze rule', () => {
  const nodes = map({ r: attentionNode([], 50), main: attentionNode(['r'], 30) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main' }), focusActive: true, inactiveDays: 1, now: attentionNow,
    branchRules: [{ name: 'main', mode: 'snooze', sha: 'main' }] });
  assert.deepEqual([...graph.visible], ['main']);
  assert.equal(graph.branchAttention.length, 0);
  assert.equal(graph.deferredCount, 0);
  assert.equal(graph.focusReason, 'integrated');
});

test('one unknown branch cannot restore the old history hidden around a known active connection', () => {
  const nodes = new Map([['root', node([])]]);
  for (let index = 1; index <= 64; index++) {
    nodes.set(`main${index}`, node([index === 1 ? 'root' : `main${index - 1}`], index));
  }
  nodes.set('active', node(['main60'], 65));
  nodes.set('unresolved', node(['notLoaded'], 66));
  const refs = map({ main: 'main64', work: 'active', exploration: 'unresolved' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  for (const sha of ['main60', 'main61', 'main62', 'main63', 'main64', 'active', 'unresolved']) {
    assert.ok(graph.included.has(sha), `required current path ${sha} remains visible`);
  }
  assert.equal(graph.included.has('root'), false);
  assert.equal(graph.included.has('main20'), false);
  assert.ok(graph.focusHidden.has('main20'));
  assert.ok(graph.missing.has('notLoaded'));
  const boundary = graph.edges.find(edge => edge.from === 'unresolved');
  assert.equal(boundary.to, 'notLoaded');
  assert.equal(boundary.missing, true);
  assert.equal(boundary.focusHidden, false);
  assert.equal(graph.focusApplied, true);
  assert.equal(graph.archived.some(branch => branch.name === 'exploration'), false);
});

test('an unknown-only branch keeps a bounded main context and never fabricates its attachment', () => {
  const nodes = new Map([['root', node([])]]);
  for (let index = 1; index <= 12; index++) {
    nodes.set(`main${index}`, node([index === 1 ? 'root' : `main${index - 1}`], index));
  }
  nodes.set('unresolved', node(['notLoaded'], 13));
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main12', exploration: 'unresolved' }),
    focusActive: true, compressed: false });
  assert.deepEqual([...graph.included].sort(), ['main10', 'main11', 'main12', 'unresolved']);
  assert.ok(graph.missing.has('notLoaded'));
  assert.ok(graph.edges.some(edge => edge.from === 'main10' && edge.to === 'main9' && edge.focusHidden));
  assert.ok(graph.edges.some(edge => edge.from === 'unresolved' && edge.to === 'notLoaded' && edge.missing));
  assert.equal(graph.edges.some(edge => edge.from === 'unresolved' && /^main/.test(edge.to)), false);
});

test('fully integrated side loops after an active fork do not expand the focused main spine', () => {
  const nodes = map({ root: node([]), contact: node(['root']), first: node(['contact']),
    retiredA: node(['contact']), retiredB: node(['retiredA']), merge: node(['first', 'retiredB']),
    second: node(['merge']), main: node(['second']), active: node(['contact']) });
  const refs = map({ main: 'main', retired: 'retiredB', work: 'active' });
  const graph = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.deepEqual([...graph.included].sort(), ['active', 'contact', 'first', 'main', 'merge', 'second']);
  assert.ok(graph.archived.some(branch => branch.name === 'retired'));
  assert.ok(graph.focusHidden.has('retiredA') && graph.focusHidden.has('retiredB'));
  for (const [child, parent] of [['active', 'contact'], ['main', 'second'], ['second', 'merge'], ['merge', 'first'], ['first', 'contact']]) {
    assert.ok(graph.edges.some(edge => edge.from === child && edge.to === parent && !edge.focusHidden && !edge.missing),
      `the real path ${child} to ${parent} is retained`);
  }
  const full = prepareFlowGraph({ nodes, refs, focusActive: false, compressed: false });
  assert.ok(full.included.has('retiredA') && full.included.has('retiredB'));
});

test('an active off-spine contact keeps a real minimal bridge without a second retired merge loop', () => {
  const nodes = map({ root: node([]), trunk: node(['root']), contact: node(['root']),
    left: node(['contact']), right: node(['contact']), joined: node(['left', 'right']),
    integrated: node(['trunk', 'joined']), main: node(['integrated']), active: node(['contact']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main', work: 'active' }), focusActive: true, compressed: false });
  for (const sha of ['contact', 'active', 'joined', 'integrated', 'main']) assert.ok(graph.included.has(sha));
  assert.equal(graph.included.has('left') && graph.included.has('right'), false,
    'one proven bridge is sufficient; the already closed parallel loop stays hidden');
  assert.ok(graph.included.has('left') || graph.included.has('right'));
  const visited = new Set(), pending = ['main'];
  while (pending.length) {
    const sha = pending.pop();
    if (visited.has(sha)) continue;
    visited.add(sha);
    for (const parent of nodes.get(sha)?.parents || []) if (graph.included.has(parent)) pending.push(parent);
  }
  assert.ok(visited.has('contact'), 'the retained bridge is an actual ancestor route to main');
  assert.ok(graph.edges.some(edge => edge.from === 'active' && edge.to === 'contact' && !edge.focusHidden));
});

test('focused compression can follow the surviving second parent without inventing a main edge', () => {
  const nodes = map({ root: node([]), trunk: node(['root']), contact: node(['root']), side: node(['contact']),
    integrated: node(['trunk', 'side']), main: node(['integrated']), active: node(['contact']) });
  const graph = prepareFlowGraph({ nodes, refs: map({ main: 'main', work: 'active' }), focusActive: true, compressed: true });
  assert.equal(graph.visible.has('trunk'), false);
  assert.equal(graph.visible.has('integrated'), false);
  const bridge = graph.edges.find(edge => edge.from === 'main' && edge.to === 'contact' && !edge.focusHidden);
  assert.ok(bridge);
  assert.deepEqual(bridge.path, ['main', 'integrated', 'side', 'contact']);
  assert.deepEqual(bridge.hidden, ['integrated', 'side']);
  for (const edge of graph.edges) for (let index = 0; index < edge.path.length - 1; index++) {
    assert.ok(nodes.get(edge.path[index]).parents.includes(edge.path[index + 1]), 'every contracted segment is an original parent edge');
  }
  const restored = prepareFlowGraph({ nodes, refs: map({ main: 'main', work: 'active' }), focusActive: true,
    compressed: true, expanded: new Set(bridge.hidden) });
  assert.ok(restored.visible.has('integrated') && restored.visible.has('side'));
});

test('transient integration keeps only proven newly merged bridges and releases them after the animation', () => {
  const nodes = map({ root: node([]), trunk: node(['root']), sideStart: node(['root']),
    mergedHead: node(['sideStart']), merge: node(['trunk', 'mergedHead']), main: node(['merge']),
    pending: node(['trunk']), unrelated: node([]) });
  const refs = map({ main: 'main', completed: 'mergedHead' });
  const integratingHeads = new Set(['mergedHead', 'unrelated', 'unloaded', 'main']);
  const during = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false, integratingHeads });
  assert.equal(during.focusReason, 'integrating');
  assert.deepEqual([...during.integratingHeads], ['mergedHead']);
  assert.equal(during.activeHeads.size, 0, 'a transient animation does not relabel an integrated branch as active');
  for (const sha of ['mergedHead', 'merge', 'main']) assert.ok(during.included.has(sha));
  for (const [child, parent] of [['main', 'merge'], ['merge', 'mergedHead']]) {
    assert.ok(during.edges.some(edge => edge.from === child && edge.to === parent && !edge.focusHidden && !edge.missing));
  }
  assert.equal(during.included.has('unrelated'), false);
  assert.equal(during.included.has('unloaded'), false);
  for (const edge of during.edges) for (let index = 0; index < edge.path.length - 1; index++) {
    assert.ok(nodes.get(edge.path[index]).parents.includes(edge.path[index + 1]), 'the animated bridge follows original parent edges');
  }
  const compactDuring = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: true, integratingHeads });
  assert.ok(compactDuring.visible.has('mergedHead'), 'the integration endpoint survives compression during its animation');
  assert.deepEqual(compactDuring.edges.find(edge => edge.from === 'main' && edge.to === 'mergedHead')?.path,
    ['main', 'merge', 'mergedHead']);
  const after = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.equal(after.focusReason, 'integrated');
  assert.deepEqual([...after.visible], ['main']);
  assert.equal(after.integratingHeads.size, 0);
  assert.deepEqual([...integratingHeads], ['mergedHead', 'unrelated', 'unloaded', 'main'], 'caller-owned transient state is not mutated');

  refs.set('ongoing', 'pending');
  const mixed = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false,
    integratingHeads: new Set(['mergedHead', 'pending']) });
  assert.equal(mixed.focusReason, 'integrating');
  assert.deepEqual([...mixed.integratingHeads], ['mergedHead']);
  assert.ok(mixed.activeHeads.has('pending') && mixed.included.has('pending') && mixed.included.has('mergedHead'));
  const continuing = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false });
  assert.equal(continuing.focusReason, 'active');
  assert.ok(continuing.included.has('pending'));
  assert.equal(continuing.included.has('mergedHead'), false);
  const notMerged = prepareFlowGraph({ nodes, refs, focusActive: true, compressed: false,
    integratingHeads: new Set(['pending', 'unrelated', 'unloaded']) });
  assert.equal(notMerged.focusReason, 'active');
  assert.equal(notMerged.integratingHeads.size, 0, 'non-ancestors cannot be promoted to an integration');
});


test('an arriving merge keeps its preceding main head throughout the integration transition', () => {
  const nodes = map({ root: node([]), previous: node(['root']), side: node(['previous']), merged: node(['previous', 'side']) });
  const refs = map({ main: 'merged', work: 'side' });
  const during = prepareFlowGraph({ nodes, refs, focusActive: true, integratingHeads: new Set(['side']) });
  assert.equal(during.integrationBase, 'previous');
  assert.ok(during.visible.has('previous'));
  for (const parent of ['previous', 'side']) assert.ok(during.edges.some(edge => edge.from === 'merged' && edge.to === parent && !edge.focusHidden));
  const after = prepareFlowGraph({ nodes, refs, focusActive: true });
  assert.deepEqual([...after.visible], ['merged']);
  assert.equal(after.integrationBase, '');
});
