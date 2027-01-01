const SVG_NS = 'http://www.w3.org/2000/svg';
const FALLBACK_COLOR = '#8295b5';
const MAIN_COLOR = '#73d5c2';
const parentsOf = node => [...new Set((Array.isArray(node?.parents) ? node.parents : []).filter(parent => typeof parent === 'string'))];
const dateOf = node => Date.parse(node?.date) || 0;
const safeColor = color => /^#[\da-f]{3,8}$/i.test(color || '') ? color : FALLBACK_COLOR;
const asSet = value => value instanceof Set ? value : new Set(value || []);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** A positive path proves inclusion. A missing path never proves non-inclusion. */
export function traceFlowAncestors(heads, nodes) {
  const visited = new Set();
  const missing = new Set();
  const pending = [...heads];
  while (pending.length) {
    const sha = pending.pop();
    if (visited.has(sha) || missing.has(sha)) continue;
    if (!nodes.has(sha)) { missing.add(sha); continue; }
    visited.add(sha);
    pending.push(...parentsOf(nodes.get(sha)));
  }
  return { visited, missing, complete: missing.size === 0 };
}

/**
 * Contract only one-parent/one-child interiors. Every compressed edge retains
 * its exact child-to-parent SHA chain, including distinct parallel paths.
 * Ref names proven reachable from the main head can be filed away as labels;
 * this is neither a PR state nor a claim that the engineering work is complete.
 */
export function prepareFlowGraph({ nodes = new Map(), refs = new Map(), main = 'main',
  selected = '', compressed = true, expanded = new Set(), filterHeads = null, maxNodes = 420 } = {}) {
  const mainHead = refs.get(main) || '';
  const mainTrace = traceFlowAncestors(mainHead ? [mainHead] : [], nodes);
  const heads = filterHeads === null ? [...refs.values()] : [...filterHeads];
  const trace = traceFlowAncestors(heads.length ? heads : refs.size ? [] : [...nodes.keys()], nodes);
  const included = trace.visited;
  const children = new Map([...included].map(sha => [sha, new Set()]));
  const refNames = new Map();
  const archived = [];
  const uncertain = [];
  const effectiveHeads = new Set(mainHead ? [mainHead] : []);
  for (const [name, sha] of refs) {
    if (!refNames.has(sha)) refNames.set(sha, []);
    refNames.get(sha).push(name);
    if (name === main) continue;
    if (mainHead && mainTrace.visited.has(sha)) archived.push({ name, sha });
    else {
      effectiveHeads.add(sha);
      if (!nodes.has(sha) || !mainTrace.complete || !mainHead) uncertain.push({ name, sha });
    }
  }
  for (const sha of included) {
    for (const parent of parentsOf(nodes.get(sha))) children.get(parent)?.add(sha);
  }
  const expandedSet = asSet(expanded);
  const retained = new Set();
  for (const sha of included) {
    const parents = parentsOf(nodes.get(sha));
    if (!compressed || sha === selected || expandedSet.has(sha) || effectiveHeads.has(sha)
      || parents.length !== 1 || children.get(sha).size !== 1
      || parents.some(parent => !included.has(parent))) retained.add(sha);
  }
  const fullEdges = [];
  for (const child of retained) {
    for (const [index, firstParent] of parentsOf(nodes.get(child)).entries()) {
      let parent = firstParent;
      const hidden = [];
      const walked = new Set([child]);
      while (included.has(parent) && !retained.has(parent) && !walked.has(parent)) {
        walked.add(parent);
        hidden.push(parent);
        parent = parentsOf(nodes.get(parent))[0];
      }
      fullEdges.push({ key: `${child}:${index}:${firstParent}`, from: child, to: parent,
        hidden, path: [child, ...hidden, parent], missing: !included.has(parent), windowed: false,
        sourceParent: firstParent });
    }
  }
  // The display window does not connect across omitted junctions. Its cut edges
  // explicitly end at a window boundary, distinct from not-yet-loaded history.
  const budget = Math.max(20, Math.min(2000, Number(maxNodes) || 420));
  let visible = retained;
  if (retained.size > budget) {
    const ranked = [...retained].sort((a, b) => {
      const priority = sha => sha === selected ? 3 : sha === mainHead ? 2 : effectiveHeads.has(sha) ? 1 : 0;
      return priority(b) - priority(a) || dateOf(nodes.get(b)) - dateOf(nodes.get(a)) || a.localeCompare(b);
    });
    visible = new Set(ranked.slice(0, budget));
  }
  const edges = fullEdges.filter(edge => visible.has(edge.from)).map(edge =>
    included.has(edge.to) && !visible.has(edge.to) ? { ...edge, windowed: true } : edge);
  return { nodes, refs, main, mainHead, included, children, visible, retained, edges,
    refNames, effectiveHeads, archived, uncertain, mainIncluded: mainTrace.visited,
    mainHistoryComplete: mainTrace.complete, missing: trace.missing,
    hiddenCount: included.size - retained.size, omittedCount: retained.size - visible.size,
    compressed, selected };
}

function topologyLevels(graph) {
  const levels = new Map([...graph.visible].map(sha => [sha, 0]));
  const indegrees = new Map([...graph.visible].map(sha => [sha, 0]));
  const children = new Map([...graph.visible].map(sha => [sha, []]));
  for (const edge of graph.edges) {
    if (edge.missing || edge.windowed || !graph.visible.has(edge.to)) continue;
    indegrees.set(edge.from, indegrees.get(edge.from) + 1);
    children.get(edge.to).push(edge.from);
  }
  const ready = [...graph.visible].filter(sha => !indegrees.get(sha)).sort();
  let index = 0;
  while (index < ready.length) {
    const sha = ready[index++];
    for (const child of children.get(sha)) {
      levels.set(child, Math.max(levels.get(child), levels.get(sha) + 1));
      indegrees.set(child, indegrees.get(child) - 1);
      if (indegrees.get(child) === 0) ready.push(child);
    }
  }
  return { levels, cyclic: ready.length !== graph.visible.size };
}

/** Pure, deterministic world coordinates. Positions are topological, not a time axis. */
export function layoutFlowGraph(graph, { groups = [], byBranch = new Map(), laneOrder = new Map() } = {}) {
  const groupById = new Map(groups.map(group => [group.id, group]));
  const branchGroup = name => byBranch instanceof Map ? byBranch.get(name) : byBranch?.[name];
  const spine = new Set();
  let cursor = graph.mainHead;
  while (cursor && graph.nodes.has(cursor) && !spine.has(cursor)) {
    spine.add(cursor);
    cursor = parentsOf(graph.nodes.get(cursor))[0];
  }
  const assignment = new Map([...spine].map(sha => [sha, 'main']));
  const pending = [...graph.refs].filter(([name]) => name !== graph.main)
    .sort(([a], [b]) => a.localeCompare(b)).map(([name, sha]) => ({ sha, group: branchGroup(name) || 'history' }));
  let offset = 0;
  while (offset < pending.length) {
    const { sha, group } = pending[offset++];
    if (!graph.nodes.has(sha) || assignment.has(sha)) continue;
    assignment.set(sha, group);
    for (const parent of parentsOf(graph.nodes.get(sha))) pending.push({ sha: parent, group });
  }
  // Deleted refs leave authentic side paths in the loaded graph. Keep them in a
  // neutral history lane rather than inventing a workstream or an author.
  for (const sha of graph.visible) if (!assignment.has(sha)) assignment.set(sha, 'history');
  const lanes = new Map(laneOrder);
  const used = new Set([...assignment.values()].filter(id => id !== 'main'));
  for (const id of lanes.keys()) if (!used.has(id)) lanes.delete(id);
  for (const id of [...used].sort()) if (!lanes.has(id)) {
    let number = 0, lane;
    do { lane = (number % 2 ? 1 : -1) * (Math.floor(number / 2) + 1); number++; }
    while ([...lanes.values()].includes(lane));
    lanes.set(id, lane);
  }
  const { levels, cyclic } = topologyLevels(graph);
  const maxLevel = Math.max(1, ...levels.values());
  const occupancy = new Map();
  const positions = new Map();
  const colors = new Map();
  for (const sha of [...graph.visible].sort((a, b) => levels.get(a) - levels.get(b) || a.localeCompare(b))) {
    const group = assignment.get(sha);
    const lane = group === 'main' ? 0 : lanes.get(group) || 1;
    const level = levels.get(sha);
    const key = `${group}:${level}`;
    const sibling = occupancy.get(key) || 0;
    occupancy.set(key, sibling + 1);
    const spread = sibling ? (sibling % 2 ? -1 : 1) * Math.ceil(sibling / 2) * 19 : 0;
    const x = (level / maxLevel - .5) * 900;
    const y = lane * 85 + spread;
    const z = lane ? 52 + Math.min(3, Math.abs(lane)) * 15 + Math.abs(spread) * .25 : 0;
    positions.set(sha, { x, y, z, group, level });
    colors.set(sha, group === 'main' ? MAIN_COLOR : safeColor(groupById.get(group)?.color));
  }
  return { positions, colors, assignment, spine, laneOrder: lanes, levels, cyclic, groups: groupById };
}

function element(document, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function svg(document, tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

/** No network, token, localStorage or repository mutation is used by this view. */
export function createFlowView(host, { onSelect = () => {}, onStateChange = () => {} } = {}) {
  const document = host.ownerDocument;
  const window = document.defaultView;
  let payload = null, graph = null, world = null;
  let mode = '3d', compressed = true, yaw = -18, pitch = 34, zoom = 100, maxNodes = 160;
  let selected = '', frame = 0, motionTimer = 0, disposed = false, hadData = false;
  let previousIds = new Set(), currentArrivals = new Set();
  const arrivalDeadlines = new Map();
  let expanded = new Set(), laneOrder = new Map();
  let projected = new Map(), nodeButtons = new Map(), edgePaths = [], foldButtons = [];
  let projectionBounds = null;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const isMotionAllowed = () => !reducedMotion?.matches && !document.body?.classList.contains('motion-off');
  const motionNow = () => window.performance.now();

  host.classList.add('flow-host');
  host.dataset.mode = mode;
  host.dataset.compressed = String(compressed);
  const toolbar = element(document, 'div', 'flow-controls');
  const compressLabel = element(document, 'label', 'flow-switch');
  const compressInput = element(document, 'input');
  compressInput.type = 'checkbox'; compressInput.checked = true;
  compressInput.setAttribute('aria-label', '自动收拢历史');
  compressLabel.append(compressInput, document.createTextNode('自动收拢历史'));
  const cameraLabel = element(document, 'label', 'flow-camera');
  const cameraInput = element(document, 'input');
  cameraInput.type = 'range'; cameraInput.min = '-65'; cameraInput.max = '65'; cameraInput.step = '1'; cameraInput.value = String(yaw);
  cameraInput.setAttribute('aria-label', '旋转视角');
  cameraLabel.append(element(document, 'span', '', '视角'), cameraInput);
  const zoomLabel = element(document, 'label', 'flow-zoom');
  const zoomInput = element(document, 'input');
  zoomInput.type = 'range'; zoomInput.min = '70'; zoomInput.max = '160'; zoomInput.step = '5'; zoomInput.value = String(zoom);
  zoomInput.setAttribute('aria-label', '缩放');
  zoomLabel.append(element(document, 'span', '', '缩放'), zoomInput);
  const fitButton = element(document, 'button', 'flow-fit', '复位视角'); fitButton.type = 'button';
  toolbar.append(compressLabel, cameraLabel, zoomLabel, fitButton);
  const summary = element(document, 'div', 'flow-summary');
  const counts = element(document, 'span', 'flow-counts', '等待加载提交');
  const archive = element(document, 'span', 'flow-archive');
  summary.append(counts, archive);
  const stage = element(document, 'div', 'flow-stage');
  const scene = svg(document, 'svg', { class: 'flow-scene', role: 'img', 'aria-label': '三维开发汇合图，节点与连线来自真实 Git 父子关系' });
  const plane = svg(document, 'g', { class: 'flow-plane', 'aria-hidden': 'true' });
  const edgesLayer = svg(document, 'g', { class: 'flow-edges', 'aria-hidden': 'true' });
  const boundsLayer = svg(document, 'g', { class: 'flow-boundaries', 'aria-hidden': 'true' });
  scene.append(plane, edgesLayer, boundsLayer);
  const overlay = element(document, 'div', 'flow-overlay');
  const empty = element(document, 'div', 'flow-empty');
  empty.append(element(document, 'strong', '', '等待提交生长'), element(document, 'span', '', '连接仓库后，分支与汇合会沿真实关系出现。'));
  stage.append(scene, overlay, empty);
  const legend = element(document, 'div', 'flow-legend'); legend.setAttribute('aria-label', '词语聚类方向');
  const footer = element(document, 'div', 'flow-footer');
  const hint = element(document, 'span', 'flow-hint', '拖动旋转 · 点击节点查看提交 · 点击数字展开历史');
  const moreButton = element(document, 'button', 'flow-show-more', '显示更多节点'); moreButton.type = 'button'; moreButton.hidden = true;
  footer.append(hint, moreButton);
  const event = element(document, 'div', 'flow-event'); event.setAttribute('role', 'status'); event.setAttribute('aria-live', 'polite');
  host.replaceChildren(toolbar, summary, stage, legend, footer, event);

  function clearArrivals() {
    window.clearTimeout(motionTimer); motionTimer = 0;
    currentArrivals.clear(); arrivalDeadlines.clear(); event.classList.remove('visible');
  }
  function pruneArrivals(ids, now = motionNow()) {
    for (const [sha, deadline] of arrivalDeadlines) if (deadline <= now || !ids.has(sha)) arrivalDeadlines.delete(sha);
    currentArrivals = new Set(arrivalDeadlines.keys());
  }
  function arrivalDelay(sha) { return `${-Math.max(0, motionNow() - (arrivalDeadlines.get(sha) - 1800))}ms`; }
  function finishArrivalWindow() {
    window.clearTimeout(motionTimer);
    if (!arrivalDeadlines.size) { event.classList.remove('visible'); return; }
    const remaining = Math.max(1, Math.min(...arrivalDeadlines.values()) - motionNow());
    motionTimer = window.setTimeout(() => {
      pruneArrivals(previousIds);
      for (const [sha, button] of nodeButtons) if (!currentArrivals.has(sha)) button.classList.remove('is-arrival', 'is-merge-arrival');
      for (const { edge, path } of edgePaths) if (!currentArrivals.has(edge.from)) path.classList.remove('is-arrival');
      finishArrivalWindow();
    }, remaining);
  }

  function notify() {
    onStateChange({ mode, compressed, yaw, pitch, zoom, visible: graph?.visible.size || 0,
      collapsed: graph?.hiddenCount || 0, archived: graph?.archived.length || 0 });
  }
  function selectNode(sha, notifyParent = true) {
    selected = sha;
    for (const [id, button] of nodeButtons) {
      button.classList.toggle('is-selected', id === sha);
      button.setAttribute('aria-pressed', String(id === sha));
    }
    if (notifyParent) onSelect(sha);
  }
  function rawPoint(point) {
    if (mode === '2d') return { x: point.x, y: point.y, depth: point.z };
    const a = yaw * Math.PI / 180, b = pitch * Math.PI / 180;
    const x = point.x * Math.cos(a) - point.y * Math.sin(a);
    const y = point.x * Math.sin(a) + point.y * Math.cos(a);
    return { x, y: y * Math.sin(b) - point.z * Math.cos(b), depth: y * Math.cos(b) + point.z * Math.sin(b) };
  }
  function camera() {
    const width = Math.max(280, stage.clientWidth || 700);
    const height = Math.max(260, stage.clientHeight || 430);
    scene.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const raw = [...world.positions.values()].map(rawPoint);
    const xs = raw.map(point => point.x), ys = raw.map(point => point.y);
    const minX = Math.min(-140, ...xs), maxX = Math.max(140, ...xs);
    const minY = Math.min(-80, ...ys), maxY = Math.max(80, ...ys);
    const scale = Math.min((width - 90) / Math.max(1, maxX - minX), (height - 105) / Math.max(1, maxY - minY)) * zoom / 100;
    projectionBounds = { width, height, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2, scale };
    return projectionBounds;
  }
  function project(point) {
    const p = rawPoint(point), b = projectionBounds;
    return { x: b.width / 2 + (p.x - b.centerX) * b.scale,
      y: b.height / 2 + (p.y - b.centerY) * b.scale, depth: p.depth };
  }
  function curve(from, to, offset = 0) {
    const dx = from.x - to.x, dy = from.y - to.y;
    const lift = clamp(Math.hypot(dx, dy) * .18, 8, 36) + offset;
    return `M ${to.x} ${to.y} C ${to.x + dx * .34} ${to.y + dy * .15 - lift}, ${from.x - dx * .34} ${from.y - dy * .15 - lift}, ${from.x} ${from.y}`;
  }
  function renderProjection() {
    frame = 0;
    if (disposed || !graph || !world || !graph.visible.size) return;
    camera();
    projected = new Map([...world.positions].map(([sha, point]) => [sha, project(point)]));
    host.dataset.mode = mode; host.dataset.yaw = String(yaw); host.dataset.zoom = String(zoom);
    cameraInput.disabled = mode === '2d';
    cameraInput.value = String(yaw); zoomInput.value = String(zoom);
    scene.setAttribute('aria-label', `${mode === '3d' ? '三维' : '平面'}开发汇合图，当前显示 ${graph.visible.size} 个节点`);
    for (const [sha, button] of nodeButtons) {
      const p = projected.get(sha);
      button.style.left = `${p.x}px`; button.style.top = `${p.y}px`;
      button.style.zIndex = String(1000 + Math.round(p.depth));
    }
    boundsLayer.replaceChildren();
    const parallel = new Map();
    const parallelOffsets = new Map();
    for (const { edge, path } of edgePaths) {
      const child = projected.get(edge.from);
      if (!child) continue;
      let parent = projected.get(edge.to);
      if (!parent || edge.missing || edge.windowed) {
        const original = world.positions.get(edge.from);
        parent = project({ ...original, x: original.x - 95 });
        const end = svg(document, 'circle', { cx: parent.x, cy: parent.y, r: 3.5, class: 'flow-boundary-dot' });
        boundsLayer.append(end);
      }
      const key = `${edge.from}:${edge.to}`;
      const serial = parallel.get(key) || 0; parallel.set(key, serial + 1);
      parallelOffsets.set(edge.key, serial * 18);
      path.setAttribute('d', path.classList.contains('is-main') && !serial
        ? `M ${parent.x} ${parent.y} L ${child.x} ${child.y}` : curve(child, parent, serial * 18));
    }
    for (const { edge, button } of foldButtons) {
      const a = projected.get(edge.from), b = projected.get(edge.to);
      if (!a || !b) { button.hidden = true; continue; }
      button.hidden = false;
      button.style.left = `${(a.x + b.x) / 2}px`; button.style.top = `${(a.y + b.y) / 2 - 24 - (parallelOffsets.get(edge.key) || 0)}px`;
    }
    plane.replaceChildren();
    if (mode === '3d') {
      for (const y of [-170, -85, 0, 85, 170]) {
        const a = project({ x: -480, y, z: -10 }), b = project({ x: 480, y, z: -10 });
        plane.append(svg(document, 'path', { d: `M ${a.x} ${a.y} L ${b.x} ${b.y}` }));
      }
      for (const x of [-450, -225, 0, 225, 450]) {
        const a = project({ x, y: -170, z: -10 }), b = project({ x, y: 170, z: -10 });
        plane.append(svg(document, 'path', { d: `M ${a.x} ${a.y} L ${b.x} ${b.y}` }));
      }
    }
    // Prefer legible frontier labels over overlapping every retained ref name.
    const labelBounds = [];
    const labelPriority = sha => sha === selected ? 3 : sha === graph.mainHead ? 2 : currentArrivals.has(sha) ? 1 : 0;
    for (const [sha, button] of [...nodeButtons].sort(([a], [b]) => labelPriority(b) - labelPriority(a))) {
      const label = button.querySelector('.flow-node-label');
      if (!label) continue;
      label.hidden = false;
      const p = projected.get(sha), width = Math.min(150, Math.max(55, label.textContent.length * 6.2 + 14));
      const box = { left: p.x - width / 2, right: p.x + width / 2, top: p.y - 39, bottom: p.y - 16 };
      const overlaps = labelBounds.some(other => !(box.right < other.left || box.left > other.right || box.bottom < other.top || box.top > other.bottom));
      const outside = box.left < 2 || box.right > projectionBounds.width - 2 || box.top < 2;
      label.hidden = (overlaps || outside) && sha !== selected && sha !== graph.mainHead;
      if (!label.hidden) labelBounds.push(box);
    }
  }
  function scheduleProjection() { if (!frame) frame = window.requestAnimationFrame(renderProjection); }

  function draw() {
    if (!payload) return;
    graph = prepareFlowGraph({ ...payload, selected, compressed, expanded, maxNodes });
    world = layoutFlowGraph(graph, { groups: payload.groups || [], byBranch: payload.byBranch || new Map(), laneOrder });
    laneOrder = world.laneOrder;
    host.dataset.compressed = String(compressed);
    compressInput.checked = compressed;
    counts.textContent = graph.included.size ? `显示 ${graph.visible.size} / ${graph.included.size} 个已加载提交${graph.hiddenCount ? ` · 折叠 ${graph.hiddenCount}` : ''}` : payload.busy ? '正在载入提交历史' : '当前方向暂无提交';
    archive.textContent = graph.archived.length ? `主线已包含 ${graph.archived.length} 个分支` : '';
    archive.title = '已沿父提交关系确认包含；不代表 PR 状态或任务完成。这里只收纳旧标签，不会删除远端分支。';
    moreButton.hidden = !graph.omittedCount;
    if (graph.omittedCount) moreButton.textContent = `再显示节点（尚有 ${graph.omittedCount}）`;
    hint.textContent = graph.missing.size ? `${mode === '3d' ? '拖动旋转 · ' : ''}${graph.missing.size} 处历史待补齐 · 点击节点查看提交`
      : `${mode === '3d' ? '拖动旋转 · ' : ''}父提交 → 新提交 · 点击数字展开历史`;
    empty.hidden = Boolean(graph.visible.size);
    empty.querySelector('strong').textContent = payload.busy ? '正在读取提交历史' : '当前方向暂无提交';
    empty.querySelector('span').textContent = payload.busy ? '先显示已加载的真实节点，随后继续补齐。' : '切换方向或读取更多历史后，这里会继续展开。';
    overlay.replaceChildren(); edgesLayer.replaceChildren(); boundsLayer.replaceChildren();
    nodeButtons = new Map(); edgePaths = []; foldButtons = [];
    const visibleHeads = new Set([...graph.effectiveHeads].filter(sha => graph.visible.has(sha)));
    const labelled = new Set([graph.mainHead, selected, ...currentArrivals]);
    for (const sha of [...visibleHeads].sort((a, b) => dateOf(graph.nodes.get(b)) - dateOf(graph.nodes.get(a))).slice(0, 10)) labelled.add(sha);
    for (const edge of graph.edges) {
      const parentGroup = world.assignment.get(edge.sourceParent);
      const color = parentGroup && parentGroup !== 'main' ? safeColor(world.groups.get(parentGroup)?.color) : world.colors.get(edge.from) || FALLBACK_COLOR;
      const mainEdge = world.spine.has(edge.from) && world.spine.has(edge.sourceParent);
      const arriving = currentArrivals.has(edge.from);
      const path = svg(document, 'path', { class: `flow-edge${mainEdge ? ' is-main' : ''}${edge.missing || edge.windowed ? ' is-boundary' : ''}${arriving ? ' is-arrival' : ''}`,
        stroke: mainEdge ? MAIN_COLOR : color, 'data-child': edge.from, 'data-parent': edge.to || '', 'data-hidden': edge.hidden.length,
        pathLength: 100, fill: 'none' });
      if (arriving) path.style.animationDelay = arrivalDelay(edge.from);
      edgesLayer.append(path); edgePaths.push({ edge, path });
      if (edge.hidden.length && !edge.missing && !edge.windowed) {
        const fold = element(document, 'button', 'flow-fold', `＋${edge.hidden.length}`); fold.type = 'button';
        fold.dataset.commits = String(edge.hidden.length);
        fold.setAttribute('aria-label', `展开折叠的 ${edge.hidden.length} 个提交`);
        fold.title = `这一段保留了 ${edge.hidden.length} 个原始提交，点击展开`;
        fold.onclick = () => { edge.hidden.forEach(sha => expanded.add(sha)); clearArrivals(); draw(); };
        overlay.append(fold); foldButtons.push({ edge, button: fold });
      }
    }
    for (const sha of graph.visible) {
      const node = graph.nodes.get(sha), parents = parentsOf(node), names = graph.refNames.get(sha) || [];
      const isMerge = parents.length > 1, isMain = sha === graph.mainHead, arriving = currentArrivals.has(sha);
      const button = element(document, 'button', `flow-node${isMerge ? ' is-merge' : ''}${isMain ? ' is-main-head' : ''}${visibleHeads.has(sha) ? ' is-head' : ''}${arriving ? ' is-arrival' : ''}${arriving && isMerge ? ' is-merge-arrival' : ''}`);
      button.type = 'button'; button.dataset.sha = sha;
      button.style.setProperty('--flow-color', world.colors.get(sha) || FALLBACK_COLOR);
      const message = String(node.message || '').split('\n')[0] || '无提交说明';
      button.setAttribute('aria-label', `${isMerge ? '合并提交' : '提交'} ${sha.slice(0, 7)} ${message}`);
      button.setAttribute('aria-pressed', String(sha === selected));
      button.title = `${names.length ? names.join(' · ') + '\n' : ''}${message}\n${sha.slice(0, 12)}`;
      button.append(element(document, 'span', 'flow-node-aura'), element(document, 'span', 'flow-node-dot'));
      if (arriving) for (const part of button.children) part.style.animationDelay = arrivalDelay(sha);
      if (labelled.has(sha)) {
        const label = isMain ? `主线 · ${graph.main}` : names[0] || message;
        button.append(element(document, 'span', 'flow-node-label', label.length > 32 ? label.slice(0, 29) + '…' : label));
      }
      button.classList.toggle('is-selected', sha === selected);
      button.onclick = () => selectNode(sha);
      overlay.append(button); nodeButtons.set(sha, button);
    }
    legend.replaceChildren();
    const mainItem = element(document, 'span', 'flow-legend-item');
    mainItem.style.setProperty('--flow-color', MAIN_COLOR);
    mainItem.append(element(document, 'i'), document.createTextNode('主线'));
    legend.append(mainItem);
    const usedGroups = new Set([...world.assignment.values()]);
    for (const group of (payload.groups || []).filter(group => group.id !== 'main' && usedGroups.has(group.id)).slice(0, 8)) {
      const item = element(document, 'span', 'flow-legend-item');
      item.style.setProperty('--flow-color', safeColor(group.color));
      item.title = group.label || group.id;
      item.append(element(document, 'i'), document.createTextNode(group.label || group.id));
      legend.append(item);
    }
    if (graph.missing.size) legend.append(element(document, 'span', 'flow-legend-boundary', '虚线：历史边界'));
    renderProjection(); notify();
  }

  function update(next) {
    if (disposed) return;
    const nextNodes = next.nodes instanceof Map ? next.nodes : new Map();
    const nextIds = new Set(nextNodes.keys());
    const arrivals = asSet(next.arrivals);
    const now = motionNow();
    if (next.isInitial || !isMotionAllowed()) clearArrivals();
    else {
      pruneArrivals(nextIds, now);
      if (hadData) for (const sha of arrivals) {
        if (nextIds.has(sha) && !previousIds.has(sha) && !arrivalDeadlines.has(sha)) arrivalDeadlines.set(sha, now + 1800);
      }
      currentArrivals = new Set(arrivalDeadlines.keys());
    }
    payload = { ...next, nodes: nextNodes, refs: next.refs instanceof Map ? next.refs : new Map() };
    selected = next.selected || '';
    if (next.mode === '2d' || next.mode === '3d') mode = next.mode;
    if (typeof next.compressed === 'boolean') compressed = next.compressed;
    previousIds = nextIds; hadData ||= nextIds.size > 0;
    if (currentArrivals.size) {
      const merges = [...currentArrivals].filter(sha => parentsOf(nextNodes.get(sha)).length > 1).length;
      event.textContent = `${next.demo ? '模拟变化' : '新观察到'} · ${currentArrivals.size} 个提交${merges ? ` · ${merges} 个汇合节点` : ''}`;
      event.classList.add('visible');
    } else if (next.isInitial) {
      event.textContent = next.busy ? '首次载入历史 · 已加载节点逐步显示' : '';
      event.classList.toggle('visible', Boolean(event.textContent));
    }
    draw();
    if (arrivalDeadlines.size) finishArrivalWindow();
    else if (!next.isInitial) event.classList.remove('visible');
  }
  function setView(next = {}) {
    if (next.mode === '2d' || next.mode === '3d') mode = next.mode;
    if (typeof next.compressed === 'boolean' && next.compressed !== compressed) { compressed = next.compressed; expanded.clear(); }
    if (typeof next.yaw === 'number' && Number.isFinite(next.yaw)) yaw = clamp(next.yaw, -65, 65);
    if (typeof next.pitch === 'number' && Number.isFinite(next.pitch)) pitch = clamp(next.pitch, 12, 65);
    if (typeof next.zoom === 'number' && Number.isFinite(next.zoom)) zoom = clamp(next.zoom, 70, 160);
    clearArrivals();
    if (payload) draw();
    else { host.dataset.mode = mode; host.dataset.compressed = String(compressed); compressInput.checked = compressed; cameraInput.disabled = mode === '2d'; cameraInput.value = String(yaw); zoomInput.value = String(zoom); }
  }
  function reset() {
    window.clearTimeout(motionTimer); window.cancelAnimationFrame(frame); frame = 0;
    payload = graph = world = null; previousIds.clear(); clearArrivals(); expanded.clear(); laneOrder.clear(); hadData = false; selected = '';
    nodeButtons.clear(); edgePaths = []; foldButtons = []; projected.clear();
    overlay.replaceChildren(); edgesLayer.replaceChildren(); boundsLayer.replaceChildren(); plane.replaceChildren(); legend.replaceChildren();
    scene.setAttribute('aria-label', '开发汇合图，等待连接仓库');
    counts.textContent = '等待加载提交'; archive.textContent = ''; event.textContent = ''; event.classList.remove('visible'); moreButton.hidden = true;
    empty.hidden = false; empty.querySelector('strong').textContent = '等待提交生长'; empty.querySelector('span').textContent = '连接仓库后，分支与汇合会沿真实关系出现。';
    hint.textContent = '拖动旋转 · 点击节点查看提交 · 点击数字展开历史';
  }
  compressInput.onchange = () => { compressed = compressInput.checked; expanded.clear(); clearArrivals(); draw(); };
  cameraInput.oninput = () => { yaw = Number(cameraInput.value); scheduleProjection(); notify(); };
  zoomInput.oninput = () => { zoom = Number(zoomInput.value); scheduleProjection(); notify(); };
  fitButton.onclick = () => { yaw = -18; pitch = 34; zoom = 100; scheduleProjection(); notify(); };
  moreButton.onclick = () => { maxNodes = Math.min(2000, maxNodes + 300); clearArrivals(); draw(); };
  let drag = null;
  const pointerDown = e => {
    if (mode !== '3d' || e.button !== 0 || e.target.closest('button,input,label')) return;
    drag = { x: e.clientX, y: e.clientY, yaw, pitch, id: e.pointerId };
    stage.setPointerCapture?.(e.pointerId); stage.classList.add('is-dragging');
  };
  const pointerMove = e => {
    if (!drag || drag.id !== e.pointerId) return;
    yaw = Math.round(clamp(drag.yaw + (e.clientX - drag.x) * .25, -65, 65));
    pitch = clamp(drag.pitch + (e.clientY - drag.y) * .16, 12, 65);
    scheduleProjection();
  };
  const pointerUp = () => { if (drag) notify(); drag = null; stage.classList.remove('is-dragging'); };
  stage.addEventListener('pointerdown', pointerDown); stage.addEventListener('pointermove', pointerMove);
  stage.addEventListener('pointerup', pointerUp); stage.addEventListener('pointercancel', pointerUp);
  const resizeObserver = typeof window.ResizeObserver === 'function' ? new window.ResizeObserver(scheduleProjection) : null;
  resizeObserver?.observe(stage);
  return { update, setView, reset, getSettings: () => ({ mode, compressed, yaw, pitch, zoom }), getState: () => ({ mode, compressed, yaw, pitch, zoom, visible: graph?.visible.size || 0, collapsed: graph?.hiddenCount || 0, archived: graph?.archived.length || 0 }),
    destroy() { reset(); disposed = true; resizeObserver?.disconnect(); stage.removeEventListener('pointerdown', pointerDown); stage.removeEventListener('pointermove', pointerMove); stage.removeEventListener('pointerup', pointerUp); stage.removeEventListener('pointercancel', pointerUp); host.replaceChildren(); } };
}
