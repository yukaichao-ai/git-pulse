import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareFlowGraph, layoutFlowGraph, traceFlowAncestors } from './flow.js';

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
