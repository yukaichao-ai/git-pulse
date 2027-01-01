const SVG_NS = 'http://www.w3.org/2000/svg';
const FALLBACK_COLOR = '#8295b5';
const MAIN_COLOR = '#73d5c2';
const parentsOf = node => [...new Set((Array.isArray(node?.parents) ? node.parents : []).filter(parent => typeof parent === 'string'))];
const dateOf = node => Date.parse(node?.date) || 0;
const safeColor = color => /^#[\da-f]{3,8}$/i.test(color || '') ? color : FALLBACK_COLOR;
const asSet = value => value instanceof Set ? value : new Set(value || []);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const INACTIVE_OPTIONS = [0, 1, 3, 7, 14, 30];
const DAY_MS = 24 * 60 * 60 * 1000;
function copyBranchRules(value) {
  const rules = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item.name !== 'string' || !item.name || item.name.length > 512) continue;
    if (item.mode === 'pin') rules.set(item.name, { name: item.name, mode: 'pin' });
    else if (item.mode === 'snooze' && typeof item.sha === 'string' && item.sha) rules.set(item.name, { name: item.name, mode: 'snooze', sha: item.sha });
    if (rules.size === 500) break;
  }
  return [...rules.values()];
}

function branchAttention({ name, sha, nodes, rule, inactiveDays, autoHideInactive, observedActivity, now, applied }) {
  const node = nodes.get(sha), committedAt = Date.parse(node?.date);
  const observation = observedActivity instanceof Map ? observedActivity.get(name) : null;
  const observedAt = observation?.sha === sha && Number.isFinite(observation.at) ? observation.at : -Infinity;
  let status = 'active';
  if (rule?.mode === 'pin') status = 'pinned';
  else if (rule?.mode === 'snooze' && rule.sha === sha) status = 'snooze';
  // A pause belongs to one exact head. Its replacement returns immediately,
  // even when that commit carries an old author/committer timestamp.
  else if (rule?.mode === 'snooze' && rule.sha !== sha) status = 'active';
  else if (!node || !Number.isFinite(committedAt)) status = 'unknown';
  else if (autoHideInactive && inactiveDays > 0 && now - Math.max(committedAt, observedAt) >= inactiveDays * DAY_MS) status = 'inactive';
  return { name, sha, status, mode: rule?.mode === 'pin' ? 'pin' : rule?.mode === 'snooze' && rule.sha === sha ? 'snooze' : 'auto',
    deferred: applied && (status === 'snooze' || status === 'inactive') };
}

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

// Keep open work and just the real bridges needed to reach the main spine.
// Missing history stays local to its branch; it must not restore every old loop.
function activeHistoryScope({ nodes, included, children, mainHead, mainIncluded, activeHeads,
  focusActive, filterHeads }) {
  const result = (kept, reason, connections = new Set(), applied = false) => ({
    included: kept, focusReason: reason, focusConnections: connections, focusApplied: applied,
    focusHidden: new Set([...included].filter(sha => !kept.has(sha))),
  });
  if (!focusActive) return result(included, 'off');
  if (filterHeads !== null) return result(included, 'filtered');
  if (!mainHead || !nodes.has(mainHead)) return result(included, 'no-main');
  if (!activeHeads.size) return result(new Set([mainHead]), 'integrated', new Set(), true);
  const outside = new Set(), contacts = new Set(), missing = new Set();
  const pending = [...activeHeads];
  while (pending.length) {
    const sha = pending.pop();
    if (mainIncluded.has(sha)) { contacts.add(sha); continue; }
    if (outside.has(sha) || missing.has(sha)) continue;
    if (!nodes.has(sha)) { missing.add(sha); continue; }
    outside.add(sha);
    pending.push(...parentsOf(nodes.get(sha)));
  }
  const spine = [], spineIndex = new Map();
  let cursor = mainHead;
  while (cursor && nodes.has(cursor) && !spineIndex.has(cursor)) {
    spineIndex.set(cursor, spine.length); spine.push(cursor);
    cursor = parentsOf(nodes.get(cursor))[0];
  }
  const kept = new Set([...outside, mainHead, ...contacts]);
  let oldestSpineIndex = 0, unresolved = missing.size > 0;
  for (const contact of contacts) {
    // Breadth-first search chooses one real bridge. Keeping every descendant
    // would bring unrelated, fully integrated side loops back into the view.
    const queue = [contact], previous = new Map([[contact, null]]);
    let meeting = '';
    for (let index = 0; index < queue.length; index++) {
      const sha = queue[index];
      if (spineIndex.has(sha)) { meeting = sha; break; }
      for (const child of [...(children.get(sha) || [])].sort()) {
        if (mainIncluded.has(child) && !previous.has(child)) { previous.set(child, sha); queue.push(child); }
      }
    }
    if (!meeting) { unresolved = true; continue; }
    oldestSpineIndex = Math.max(oldestSpineIndex, spineIndex.get(meeting));
    for (let sha = meeting; sha; sha = previous.get(sha)) kept.add(sha);
  }
  // A disconnected or incomplete branch has no invented join. A short main
  // context and its own loaded path remain visible with explicit boundaries.
  const reachesContact = new Set(contacts), queue = [...contacts];
  for (let index = 0; index < queue.length; index++) for (const child of children.get(queue[index]) || []) {
    if (outside.has(child) && !reachesContact.has(child)) { reachesContact.add(child); queue.push(child); }
  }
  unresolved ||= [...activeHeads].some(sha => !reachesContact.has(sha));
  if (unresolved) oldestSpineIndex = Math.max(oldestSpineIndex, Math.min(2, spine.length - 1));
  for (const sha of spine.slice(0, oldestSpineIndex + 1)) kept.add(sha);
  return result(kept, unresolved ? 'uncertain' : 'active', contacts, true);
}

/**
 * Contract only one-parent/one-child interiors. Every compressed edge retains
 * its exact child-to-parent SHA chain, including distinct parallel paths.
 * Ref names proven reachable from the main head can be filed away as labels;
 * this is neither a PR state nor a claim that the engineering work is complete.
 */
export function prepareFlowGraph({ nodes = new Map(), refs = new Map(), main = 'main',
  selected = '', compressed = true, focusActive = false, inactiveDays = 0, autoHideInactive = true, branchRules = [], observedActivity = new Map(),
  now = Date.now(), expanded = new Set(), filterHeads = null, maxNodes = 420, integratingHeads = new Set() } = {}) {
  const mainHead = refs.get(main) || '';
  const mainTrace = traceFlowAncestors(mainHead ? [mainHead] : [], nodes);
  const attentionApplied = focusActive && filterHeads === null;
  const attentionDays = INACTIVE_OPTIONS.includes(inactiveDays) ? inactiveDays : 0;
  const rules = new Map(copyBranchRules(branchRules).map(rule => [rule.name, rule]));
  const attention = [], deferredBranches = [];
  const refNames = new Map();
  const archived = [];
  const uncertain = [];
  const effectiveHeads = new Set(mainHead ? [mainHead] : []);
  const activeHeads = new Set();
  for (const [name, sha] of refs) {
    if (!refNames.has(sha)) refNames.set(sha, []);
    refNames.get(sha).push(name);
    if (name === main) continue;
    if (mainHead && mainTrace.visited.has(sha)) archived.push({ name, sha });
    else {
      const item = branchAttention({ name, sha, nodes, rule: rules.get(name), inactiveDays: attentionDays,
        autoHideInactive, observedActivity, now: Number.isFinite(now) ? now : Date.now(), applied: attentionApplied });
      attention.push(item);
      if (item.deferred) deferredBranches.push({ name, sha, reason: item.status });
      else { effectiveHeads.add(sha); activeHeads.add(sha); }
      if (!nodes.has(sha) || !mainTrace.complete || !mainHead) uncertain.push({ name, sha });
    }
  }
  const deferredNames = new Set(deferredBranches.map(item => item.name));
  if (deferredNames.size) for (const [sha, names] of refNames) refNames.set(sha, names.filter(name => !deferredNames.has(name)));
  const heads = filterHeads !== null ? [...filterHeads]
    : attentionApplied ? [...new Set([...(mainHead ? [mainHead] : []), ...activeHeads])] : [...refs.values()];
  const trace = traceFlowAncestors(heads.length ? heads : refs.size ? [] : [...nodes.keys()], nodes);
  const allIncluded = trace.visited;
  const allChildren = new Map([...allIncluded].map(sha => [sha, new Set()]));
  for (const sha of allIncluded) {
    for (const parent of parentsOf(nodes.get(sha))) allChildren.get(parent)?.add(sha);
  }
  const integrations = new Set([...asSet(integratingHeads)].filter(sha => allIncluded.has(sha) && mainTrace.visited.has(sha) && sha !== mainHead));
  const mainParents = parentsOf(nodes.get(mainHead));
  const integrationBase = integrations.size && mainParents.length > 1 && allIncluded.has(mainParents[0]) ? mainParents[0] : '';
  const focus = activeHistoryScope({ nodes, included: allIncluded, children: allChildren,
    mainHead, mainIncluded: mainTrace.visited, activeHeads: new Set([...activeHeads, ...integrations, ...(integrationBase ? [integrationBase] : [])]), focusActive, filterHeads });
  if (integrations.size && focus.focusApplied) focus.focusReason = 'integrating';
  if (focus.focusReason === 'integrated' && deferredBranches.length) focus.focusReason = 'deferred';
  const included = focus.included;
  const children = new Map([...included].map(sha => [sha, new Set([...(allChildren.get(sha) || [])].filter(child => included.has(child)))]));
  const missing = focus.focusApplied ? new Set() : trace.missing;
  if (focus.focusApplied) {
    for (const sha of included) for (const parent of parentsOf(nodes.get(sha))) if (!nodes.has(parent)) missing.add(parent);
    for (const head of heads) if (!nodes.has(head)) missing.add(head);
  }
  if ((focus.focusApplied || attentionApplied) && !included.has(selected)) selected = included.has(mainHead) ? mainHead
    : [...effectiveHeads].find(sha => included.has(sha)) || included.values().next().value || '';
  const expandedSet = asSet(expanded);
  const scopedParents = sha => parentsOf(nodes.get(sha)).filter((parent, index) =>
    !focus.focusApplied || included.has(parent) || !nodes.has(parent) || index === 0);
  const compressionParents = sha => {
    const parents = scopedParents(sha), connected = parents.filter(parent => included.has(parent) || !nodes.has(parent));
    return focus.focusApplied && connected.length ? connected : parents;
  };
  const retained = new Set();
  for (const sha of included) {
    const parents = compressionParents(sha);
    if (!compressed || sha === selected || expandedSet.has(sha) || effectiveHeads.has(sha) || integrations.has(sha) || sha === integrationBase
      || parents.length !== 1 || children.get(sha).size !== 1
      || parents.some(parent => !included.has(parent))) retained.add(sha);
  }
  const fullEdges = [];
  for (const child of retained) {
    for (const [index, firstParent] of scopedParents(child).entries()) {
      let parent = firstParent;
      const hidden = [];
      const walked = new Set([child]);
      while (included.has(parent) && !retained.has(parent) && !walked.has(parent)) {
        walked.add(parent);
        hidden.push(parent);
        parent = compressionParents(parent)[0];
      }
      fullEdges.push({ key: `${child}:${index}:${firstParent}`, from: child, to: parent,
        hidden, path: [child, ...hidden, parent], missing: !nodes.has(parent), windowed: false,
        focusHidden: focus.focusHidden.has(parent),
        sourceParent: firstParent });
    }
  }
  // The display window does not connect across omitted junctions. Its cut edges
  // explicitly end at a window boundary, distinct from not-yet-loaded history.
  const budget = Math.max(20, Math.min(2000, Number(maxNodes) || 420));
  let visible = retained;
  if (retained.size > budget) {
    const ranked = [...retained].sort((a, b) => {
      const priority = sha => sha === selected ? 4 : sha === mainHead ? 3 : effectiveHeads.has(sha) ? 2 : focus.focusConnections.has(sha) ? 1 : 0;
      return priority(b) - priority(a) || dateOf(nodes.get(b)) - dateOf(nodes.get(a)) || a.localeCompare(b);
    });
    visible = new Set(ranked.slice(0, budget));
  }
  const edges = fullEdges.filter(edge => visible.has(edge.from)).map(edge =>
    included.has(edge.to) && !visible.has(edge.to) ? { ...edge, windowed: true } : edge);
  return { nodes, refs, main, mainHead, included, children, visible, retained, edges,
    refNames, effectiveHeads, archived, uncertain, mainIncluded: mainTrace.visited,
    mainHistoryComplete: mainTrace.complete, missing,
    hiddenCount: included.size - retained.size, omittedCount: retained.size - visible.size,
    compressed, selected, focusActive, focusApplied: focus.focusApplied, focusHidden: focus.focusHidden,
    focusHiddenCount: focus.focusHidden.size, focusConnections: focus.focusConnections,
    focusReason: focus.focusReason, activeHeads, integratingHeads: integrations, integrationBase, inactiveDays: attentionDays, autoHideInactive, branchAttention: attention,
    deferredBranches, deferredCount: deferredBranches.length, attentionApplied };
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

function visualMeasures(importance, compressed) {
  return { scale: compressed ? .46 + .88 * importance : 1, opacity: compressed ? .18 + .82 * importance : 1 };
}

/** Pure, deterministic world coordinates. Positions are topological, not a time axis. */
export function layoutFlowGraph(graph, { groups = [], byBranch = new Map(), laneOrder = new Map(), arrivals = new Set() } = {}) {
  const groupById = new Map(groups.map(group => [group.id, group]));
  const branchGroup = name => byBranch instanceof Map ? byBranch.get(name) : byBranch?.[name];
  const spine = new Set();
  let cursor = graph.mainHead;
  while (cursor && graph.nodes.has(cursor) && !spine.has(cursor)) {
    spine.add(cursor);
    cursor = parentsOf(graph.nodes.get(cursor))[0];
  }
  const assignment = new Map([...spine].filter(sha => graph.included.has(sha)).map(sha => [sha, 'main']));
  const deferredNames = new Set((graph.deferredBranches || []).map(item => item.name));
  const pending = [...graph.refs].filter(([name]) => name !== graph.main && !deferredNames.has(name))
    .sort(([a], [b]) => a.localeCompare(b)).map(([name, sha]) => ({ sha, group: branchGroup(name) || 'history' }));
  let offset = 0;
  while (offset < pending.length) {
    const { sha, group } = pending[offset++];
    if (!graph.included.has(sha) || assignment.has(sha)) continue;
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
  const currentLevel = Math.max(1, levels.get(graph.mainHead) ?? maxLevel);
  const arriving = asSet(arrivals);
  const occupancy = new Map();
  const positions = new Map();
  const colors = new Map();
  const importance = new Map(), scale = new Map(), opacity = new Map(), baseImportance = new Map();
  for (const sha of [...graph.visible].sort((a, b) => levels.get(a) - levels.get(b) || a.localeCompare(b))) {
    const group = assignment.get(sha);
    const lane = group === 'main' ? 0 : lanes.get(group) || 1;
    const level = levels.get(sha);
    const key = `${group}:${level}`;
    const sibling = occupancy.get(key) || 0;
    occupancy.set(key, sibling + 1);
    const spread = sibling ? (sibling % 2 ? -1 : 1) * Math.ceil(sibling / 2) * 19 : 0;
    const progress = level / maxLevel;
    // A strictly increasing projection keeps the exact order of every real
    // edge while giving old sections less space. Full history stays uniform.
    const visualProgress = graph.compressed ? .12 * progress + .88 * Math.pow(progress, 2.25) : progress;
    const x = graph.visible.size === 1 ? 0 : (visualProgress - .5) * 900;
    const openness = graph.compressed ? .38 + .62 * Math.pow(progress, .8) : 1;
    const y = lane * 105 * openness + spread;
    const z = lane ? (42 + Math.min(3, Math.abs(lane)) * 18 + Math.abs(spread) * .25) * openness : 0;
    positions.set(sha, { x, y, z, group, level });
    colors.set(sha, group === 'main' ? MAIN_COLOR : safeColor(groupById.get(group)?.color));
    const recency = clamp(level / currentLevel, 0, 1);
    const mainAffinity = 1 / (1 + Math.abs(lane) * .35);
    let base = (.18 + .82 * Math.pow(recency, 1.15)) * (.45 + .55 * mainAffinity);
    if (graph.effectiveHeads.has(sha) || graph.integratingHeads?.has(sha)) base = Math.max(.64, base);
    base = clamp(base, 0, 1); baseImportance.set(sha, base);
    const strength = !graph.compressed || sha === graph.mainHead || sha === graph.selected || arriving.has(sha) ? 1 : base;
    const visual = visualMeasures(strength, graph.compressed);
    importance.set(sha, strength); scale.set(sha, visual.scale); opacity.set(sha, visual.opacity);
  }
  return { positions, colors, assignment, spine, laneOrder: lanes, levels, cyclic, groups: groupById,
    importance, scale, opacity, baseImportance };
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
  let mode = '3d', compressed = true, focusActive = true, autoHideInactive = true, inactiveDays = 7, branchRules = [], yaw = -18, pitch = 34, zoom = 100, maxNodes = 160;
  let selected = '', frame = 0, motionTimer = 0, disposed = false, hadData = false;
  let previousIds = new Set(), currentArrivals = new Set(), currentIntegrations = new Set();
  const arrivalDeadlines = new Map();
  const observedActivity = new Map();
  let observedRefs = new Map(), hasRefBaseline = false, attentionSignature = '';
  let expanded = new Set(), laneOrder = new Map();
  let projected = new Map(), nodeButtons = new Map(), edgePaths = [], foldButtons = [];
  let projectionBounds = null;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const isMotionAllowed = () => !reducedMotion?.matches && !document.body?.classList.contains('motion-off');
  const motionNow = () => window.performance.now();

  host.classList.add('flow-host');
  host.dataset.mode = mode;
  host.dataset.compressed = String(compressed);
  host.dataset.focusActive = String(focusActive);
  host.dataset.autoHideInactive = String(autoHideInactive);
  host.dataset.inactiveDays = String(inactiveDays); host.dataset.deferredCount = '0';
  const toolbar = element(document, 'div', 'flow-controls');
  const focusLabel = element(document, 'label', 'flow-switch flow-focus-switch');
  const focusInput = element(document, 'input'); focusInput.type = 'checkbox'; focusInput.checked = true;
  focusInput.setAttribute('aria-label', '聚焦当前开发');
  focusLabel.append(focusInput, document.createTextNode('聚焦当前开发'));
  const autoHideLabel = element(document, 'label', 'flow-switch flow-auto-hide-switch');
  const autoHideInput = element(document, 'input'); autoHideInput.type = 'checkbox'; autoHideInput.checked = true;
  autoHideInput.setAttribute('aria-label', '收起闲置分支');
  autoHideLabel.title = '仅控制按闲置期限自动收起；手动“暂不关注”仍保留。';
  autoHideLabel.append(autoHideInput, document.createTextNode('收起闲置分支'));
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
  const viewOptions = element(document, 'details', 'flow-view-options');
  const viewSummary = element(document, 'summary', '', '显示设置');
  const viewBody = element(document, 'div', 'flow-view-options-body');
  viewBody.append(compressLabel, cameraLabel, zoomLabel, fitButton); viewOptions.append(viewSummary, viewBody);
  toolbar.append(focusLabel, viewOptions);
  const summary = element(document, 'div', 'flow-summary');
  const counts = element(document, 'span', 'flow-counts', '等待加载提交');
  const archive = element(document, 'span', 'flow-archive');
  summary.append(counts, archive);
  const focusStatus = element(document, 'p', 'flow-focus-status'); focusStatus.setAttribute('role', 'status');
  const attentionDetails = element(document, 'details', 'flow-attention'); attentionDetails.setAttribute('aria-label', '分支关注');
  const attentionSummary = element(document, 'summary', 'flow-attention-summary', '分支管理');
  const attentionBody = element(document, 'div', 'flow-attention-body');
  const inactiveLabel = element(document, 'label', 'flow-inactive-label', '闲置期限');
  const inactiveSelect = element(document, 'select', 'flow-inactive-days'); inactiveSelect.setAttribute('aria-label', '自动收起长期未更新分支');
  for (const days of INACTIVE_OPTIONS) {
    const option = element(document, 'option', '', days ? `${days} 天未更新` : '不自动收起'); option.value = String(days); inactiveSelect.append(option);
  }
  inactiveSelect.value = String(inactiveDays); inactiveLabel.append(inactiveSelect);
  const attentionNote = element(document, 'p', 'flow-attention-note');
  attentionNote.textContent = '自动收起依据头提交日期与本页面观察到的变化。新提交会恢复关注；收起不代表已合并，不会改动 GitHub。';
  const attentionList = element(document, 'div', 'flow-attention-list'); attentionList.setAttribute('role', 'list');
  attentionList.setAttribute('aria-label', '未合入分支的关注设置');
  attentionBody.append(autoHideLabel, inactiveLabel, attentionNote, attentionList); attentionDetails.append(attentionSummary, attentionBody);
  toolbar.append(attentionDetails);
  const stage = element(document, 'div', 'flow-stage');
  const scene = svg(document, 'svg', { class: 'flow-scene', role: 'img', 'aria-label': '三维开发汇合图，节点与连线来自真实 Git 父子关系' });
  const plane = svg(document, 'g', { class: 'flow-plane', 'aria-hidden': 'true' });
  const edgesLayer = svg(document, 'g', { class: 'flow-edges', 'aria-hidden': 'true' });
  const boundsLayer = svg(document, 'g', { class: 'flow-boundaries', 'aria-hidden': 'true' });
  scene.append(plane, edgesLayer, boundsLayer);
  const overlay = element(document, 'div', 'flow-overlay');
  const empty = element(document, 'div', 'flow-empty');
  empty.append(element(document, 'strong', '', '等待提交生长'), element(document, 'span', '', '连接仓库后，分支与汇合会沿真实关系出现。'));
  const orientation = element(document, 'div', 'flow-orientation', '历史退向远处 · 当前工作在前景');
  stage.append(scene, overlay, empty, orientation);
  const legend = element(document, 'div', 'flow-legend'); legend.setAttribute('aria-label', '词语聚类方向');
  const footer = element(document, 'div', 'flow-footer');
  const hint = element(document, 'span', 'flow-hint', '拖动旋转 · 点击节点查看提交 · 点击省略号展开历史');
  const moreButton = element(document, 'button', 'flow-show-more', '显示更多节点'); moreButton.type = 'button'; moreButton.hidden = true;
  footer.append(hint, moreButton);
  const event = element(document, 'div', 'flow-event'); event.setAttribute('role', 'status'); event.setAttribute('aria-live', 'polite');
  host.replaceChildren(toolbar, focusStatus, stage, legend, footer, event);

  function clearArrivals() {
    window.clearTimeout(motionTimer); motionTimer = 0;
    currentArrivals.clear(); currentIntegrations.clear(); arrivalDeadlines.clear(); event.classList.remove('visible');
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
      if (!arrivalDeadlines.size && currentIntegrations.size) { currentIntegrations.clear(); draw(); }
      for (const [sha, button] of nodeButtons) if (!currentArrivals.has(sha)) { button.classList.remove('is-arrival', 'is-merge-arrival'); applyNodeVisual(sha, button); }
      for (const { edge, path } of edgePaths) if (!currentArrivals.has(edge.from)) path.classList.remove('is-arrival');
      for (const { edge, path } of edgePaths) applyEdgeVisual(edge, path);
      finishArrivalWindow();
    }, remaining);
  }

  function viewState() {
    return { mode, compressed, focusActive, autoHideInactive, inactiveDays, branchRules: copyBranchRules(branchRules), yaw, pitch, zoom, selected, visible: graph?.visible.size || 0,
      collapsed: graph?.hiddenCount || 0, archived: graph?.archived.length || 0,
      focusHiddenCount: graph?.focusHiddenCount || 0, focusApplied: graph?.focusApplied || false,
      focusReason: graph?.focusReason || (focusActive ? 'no-main' : 'off'),
      deferredBranches: (graph?.deferredBranches || []).map(item => ({ ...item })), deferredCount: graph?.deferredCount || 0 };
  }
  function notify() { onStateChange(viewState()); }
  function observeReferences(refs, main, isInitial) {
    const now = Date.now(), rules = new Map(branchRules.map(rule => [rule.name, rule])), expired = new Set();
    for (const [name, sha] of refs) {
      if (name === main) continue;
      const oldRule = rules.get(name), pauseExpired = oldRule?.mode === 'snooze' && oldRule.sha !== sha;
      if (pauseExpired || hasRefBaseline && !isInitial && observedRefs.get(name) !== sha) observedActivity.set(name, { sha, at: now });
      if (pauseExpired) expired.add(name);
    }
    for (const [name, item] of observedActivity) if (refs.get(name) !== item.sha) observedActivity.delete(name);
    if (expired.size) branchRules = branchRules.filter(rule => !expired.has(rule.name));
    observedRefs = new Map(refs); hasRefBaseline ||= refs.size > 0;
  }
  function setBranchMode(name, action) {
    const sha = payload?.refs.get(name);
    if (!sha || name === payload.main || !['snooze', 'pin', 'auto'].includes(action)) return;
    const nextRules = branchRules.filter(rule => rule.name !== name);
    if (action !== 'auto' && nextRules.length >= 500) {
      attentionNote.textContent = '已达到 500 条分支关注规则，请先将部分分支恢复为自动。'; return;
    }
    if (action === 'snooze') nextRules.push({ name, mode: 'snooze', sha });
    if (action === 'pin') nextRules.push({ name, mode: 'pin' });
    if (action === 'auto') observedActivity.set(name, { sha, at: Date.now() });
    branchRules = nextRules; clearArrivals(); draw();
  }
  function renderAttention() {
    const items = graph.branchAttention;
    host.dataset.inactiveDays = String(inactiveDays); host.dataset.deferredCount = String(graph.deferredCount);
    host.dataset.autoHideInactive = String(autoHideInactive); autoHideInput.checked = autoHideInactive;
    inactiveSelect.value = String(inactiveDays);
    attentionSummary.textContent = graph.deferredCount ? '分支管理 · 有已收起项' : '分支管理';
    const signature = JSON.stringify([items, inactiveDays, autoHideInactive, graph.attentionApplied]);
    if (signature === attentionSignature) return;
    attentionSignature = signature;
    const focused = document.activeElement, previousRow = focused?.closest?.('.flow-attention-row');
    const focusName = previousRow && attentionList.contains(previousRow) ? previousRow.dataset.branch : '';
    const focusAction = focusName ? focused.dataset.action : '';
    const previousScroll = attentionList.scrollTop, fragment = document.createDocumentFragment();
    for (const item of [...items].sort((a, b) => Number(b.deferred) - Number(a.deferred) || a.name.localeCompare(b.name))) {
      const row = element(document, 'div', 'flow-attention-row'); row.setAttribute('role', 'listitem');
      row.dataset.branch = item.name; row.dataset.status = item.status; row.dataset.deferred = String(item.deferred);
      const caption = element(document, 'div', 'flow-attention-caption');
      const name = element(document, 'span', 'flow-attention-name', item.name); name.title = item.name;
      const status = element(document, 'span', 'flow-attention-state', item.status === 'pinned' ? '始终关注'
        : item.status === 'snooze' ? '暂不关注' : item.status === 'inactive' ? `头提交超过 ${inactiveDays} 天`
          : item.status === 'unknown' ? '历史或日期未知 · 保留' : '自动关注');
      if (!graph.attentionApplied && ['snooze', 'inactive'].includes(item.status)) status.textContent += ' · 聚焦时生效';
      if (item.status === 'inactive') status.title = '本页面尚未观察到新的分支头变化；这不是最近推送时间。';
      caption.append(name, status);
      const actions = element(document, 'div', 'flow-attention-actions');
      for (const [action, label] of [['snooze', '暂不关注'], ['pin', '始终关注'], ['auto', '恢复自动']]) {
        const button = element(document, 'button', `flow-branch-${action}`, label); button.type = 'button'; button.dataset.action = action;
        button.setAttribute('aria-label', `${label}：${item.name}`);
        button.disabled = action === item.mode && !(action === 'auto' && item.status === 'inactive');
        button.onclick = () => setBranchMode(item.name, action); actions.append(button);
      }
      row.append(caption, actions); fragment.append(row);
    }
    if (!items.length) fragment.append(element(document, 'p', 'flow-attention-empty', '没有需要单独设置关注方式的分支。主线始终保留。'));
    attentionList.replaceChildren(fragment); attentionList.scrollTop = previousScroll;
    if (focusName && focusAction) {
      const row = [...attentionList.children].find(node => node.dataset.branch === focusName);
      row?.querySelector(`[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
    }
  }
  function selectNode(sha, notifyParent = true) {
    selected = sha;
    for (const [id, button] of nodeButtons) {
      button.classList.toggle('is-selected', id === sha);
      button.setAttribute('aria-pressed', String(id === sha));
      applyNodeVisual(id, button);
    }
    for (const { edge, path } of edgePaths) applyEdgeVisual(edge, path);
    if (notifyParent) onSelect(sha);
  }
  function applyNodeVisual(sha, button) {
    if (!world || !graph) return;
    const strength = !graph.compressed || sha === graph.mainHead || sha === selected || currentArrivals.has(sha)
      ? 1 : world.baseImportance.get(sha) ?? 1;
    const visual = visualMeasures(strength, graph.compressed);
    world.importance.set(sha, strength); world.scale.set(sha, visual.scale); world.opacity.set(sha, visual.opacity);
    button.style.setProperty('--flow-node-scale', visual.scale.toFixed(3));
    button.style.setProperty('--flow-node-opacity', visual.opacity.toFixed(3));
    button.dataset.scale = visual.scale.toFixed(3); button.dataset.opacity = visual.opacity.toFixed(3);
    button.dataset.importance = strength.toFixed(3);
  }
  function applyEdgeVisual(edge, path) {
    if (!world || !graph) return;
    const child = world.importance.get(edge.from) ?? .5, parent = world.importance.get(edge.to) ?? child;
    const strength = edge.from === selected || edge.to === selected || currentArrivals.has(edge.from) ? 1 : (child + parent) / 2;
    path.style.setProperty('--flow-edge-emphasis', (graph.compressed ? .2 + .8 * strength : 1).toFixed(3));
    path.style.setProperty('--flow-edge-width', (graph.compressed ? .7 + 1.2 * strength : 1.6).toFixed(3));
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
    const cameraPoints = [...world.positions.values()];
    for (const { edge } of edgePaths) if (edge.missing || edge.windowed || edge.focusHidden || !world.positions.has(edge.to)) {
      const origin = world.positions.get(edge.from);
      if (origin) cameraPoints.push({ ...origin, x: origin.x - 95 });
    }
    const raw = cameraPoints.map(rawPoint);
    const xs = raw.map(point => point.x), ys = raw.map(point => point.y);
    const minX = Math.min(-140, ...xs), maxX = Math.max(140, ...xs);
    const minY = Math.min(-80, ...ys), maxY = Math.max(80, ...ys);
    const scale = Math.min((width - 150) / Math.max(380, maxX - minX), (height - 150) / Math.max(230, maxY - minY)) * zoom / 100;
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
    if (projectionBounds.width < 650) {
      // A narrow camera can project several separate lanes onto the same tap
      // target. Spread nearby frontier heads vertically; real edges below use
      // these same adjusted coordinates, so their topology never changes.
      const frontier = [...new Set([...graph.effectiveHeads, ...graph.integratingHeads])]
        .filter(sha => projected.has(sha)).map(sha => ({ sha, point: projected.get(sha) }))
        .sort((a, b) => a.point.x - b.point.x || a.sha.localeCompare(b.sha));
      const bands = [];
      for (const item of frontier) {
        const band = bands.at(-1);
        if (band && item.point.x - band[0].point.x < 66) band.push(item);
        else bands.push([item]);
      }
      for (const band of bands) {
        if (band.length < 2) continue;
        band.sort((a, b) => a.point.y - b.point.y || a.sha.localeCompare(b.sha));
        const gap = Math.min(52, (projectionBounds.height - 120) / (band.length - 1));
        const span = gap * (band.length - 1), center = band.reduce((sum, item) => sum + item.point.y, 0) / band.length;
        const start = clamp(center - span / 2, 60, projectionBounds.height - 60 - span);
        band.forEach((item, index) => { item.point.y = start + gap * index; });
      }
    }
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
    const focusLabels = new Set();
    const parallel = new Map();
    const parallelOffsets = new Map();
    for (const { edge, path } of edgePaths) {
      const child = projected.get(edge.from);
      if (!child) continue;
      let parent = projected.get(edge.to);
      if (!parent || edge.missing || edge.windowed || edge.focusHidden) {
        const original = world.positions.get(edge.from);
        parent = project({ ...original, x: original.x - 95 });
        if (edge.focusHidden) {
          boundsLayer.append(svg(document, 'path', { class: 'flow-history-cut',
            d: `M ${parent.x - 5} ${parent.y - 5} l 4 10 M ${parent.x + 1} ${parent.y - 5} l 4 10` }));
          if (!focusLabels.size && world.spine.has(edge.from)) {
            const caption = svg(document, 'text', { x: parent.x, y: parent.y + 19, 'text-anchor': 'middle', class: 'flow-history-label' });
            caption.textContent = '更早的历史'; boundsLayer.append(caption); focusLabels.add(edge.from);
          }
        } else boundsLayer.append(svg(document, 'circle', { cx: parent.x, cy: parent.y, r: 3.5, class: 'flow-boundary-dot' }));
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
    // Reserve both labels and node hit areas. A current branch must not lose
    // its name just because another frontier label happens to be nearby.
    const labelBounds = [];
    const labelPriority = sha => sha === graph.mainHead ? 4 : sha === selected ? 3 : currentArrivals.has(sha) ? 2 : 1;
    for (const [sha, button] of [...nodeButtons].sort(([a], [b]) => labelPriority(b) - labelPriority(a))) {
      const label = button.querySelector('.flow-node-label');
      if (!label) continue;
      label.hidden = false;
      const p = projected.get(sha), width = label.offsetWidth || 150, height = label.offsetHeight || 50;
      const preferred = world.positions.get(sha).y > 0 ? 'below' : 'above';
      const sides = [preferred, preferred === 'above' ? 'below' : 'above', 'right', 'left'];
      let placed = null;
      for (const extra of [0, 30, 60, 90]) {
        for (const side of sides) {
          const gap = 23 + extra;
          const left = side === 'right' ? p.x + gap : side === 'left' ? p.x - gap - width : p.x - width / 2;
          const top = side === 'above' ? p.y - gap - height : side === 'below' ? p.y + gap : p.y - height / 2;
          const box = { left, right: left + width, top, bottom: top + height, extra };
          const overlaps = labelBounds.some(other => !(box.right + 8 < other.left || box.left - 8 > other.right || box.bottom + 7 < other.top || box.top - 7 > other.bottom));
          const coversNode = [...projected].some(([other, point]) => other !== sha && point.x + 14 > box.left && point.x - 14 < box.right && point.y + 14 > box.top && point.y - 14 < box.bottom);
          const outside = box.left < 8 || box.right > projectionBounds.width - 8 || box.top < 8 || box.bottom > projectionBounds.height - 8;
          if (!overlaps && !coversNode && !outside) { placed = box; break; }
        }
        if (placed) break;
      }
      label.hidden = !placed && sha !== selected && sha !== graph.mainHead;
      if (!placed) placed = { left: clamp(p.x - width / 2, 8, projectionBounds.width - width - 8), top: Math.max(8, p.y - height - 25), right: p.x + width / 2, bottom: p.y - 25, extra: 0 };
      if (!label.hidden) {
        labelBounds.push(placed);
        label.style.left = `${placed.left - p.x + button.offsetWidth / 2}px`;
        label.style.top = `${placed.top - p.y + button.offsetHeight / 2}px`;
        label.style.bottom = 'auto'; label.style.right = 'auto'; label.style.transform = 'none';
        if (placed.extra) boundsLayer.append(svg(document, 'path', { class: 'flow-label-guide',
          d: `M ${p.x} ${p.y} L ${clamp(p.x, placed.left, placed.right)} ${clamp(p.y, placed.top, placed.bottom)}`,
          stroke: world.colors.get(sha) || FALLBACK_COLOR }));
      }
    }
  }

  function scheduleProjection() { if (!frame) frame = window.requestAnimationFrame(renderProjection); }

  function draw() {
    if (!payload) return;
    graph = prepareFlowGraph({ ...payload, selected, compressed, focusActive, autoHideInactive, inactiveDays, branchRules, observedActivity, expanded, maxNodes, integratingHeads: currentIntegrations });
    selected = graph.selected;
    world = layoutFlowGraph(graph, { groups: payload.groups || [], byBranch: payload.byBranch || new Map(), laneOrder, arrivals: currentArrivals });
    laneOrder = world.laneOrder;
    host.dataset.compressed = String(compressed);
    host.dataset.focusActive = String(focusActive);
    compressInput.checked = compressed; focusInput.checked = focusActive;
    counts.textContent = graph.included.size ? '开发汇合图' : '等待加载提交';
    archive.textContent = graph.archived.length ? '已整合的分支已收起' : '';
    focusStatus.dataset.reason = graph.focusReason;
    focusStatus.textContent = graph.focusReason === 'integrated' ? '当前分支已汇入主线'
      : graph.focusReason === 'integrating' ? '分支正在汇入主线'
        : graph.focusReason === 'deferred' ? '主线已就绪 · 其余分支已收起'
          : graph.focusReason === 'active' ? '正在开发的分支，与主线的真实连接'
            : graph.focusReason === 'filtered' ? '所选分支 · 完整关系'
              : graph.focusReason === 'uncertain' ? '部分连接尚未补齐 · 保留真实历史边界'
                : graph.focusReason === 'no-main' ? '等待主线连接 · 先显示已加载的分支' : '完整历史 · 可开启聚焦，只看当前开发';
    focusStatus.title = '聚焦只保留开放分支与主线之间的真实连接。暂不关注不代表已合并。关闭后可查看完整已加载历史。';
    renderAttention();
    moreButton.hidden = !graph.omittedCount;
    if (graph.omittedCount) moreButton.textContent = '展开更多历史';
    hint.textContent = graph.missing.size ? `${mode === '3d' ? '拖动旋转 · ' : ''}虚线尽头的历史待补齐 · 点击节点查看提交`
      : `${mode === '3d' ? '拖动旋转 · ' : ''}父提交 → 新提交 · 点击省略号展开历史`;
    empty.hidden = Boolean(graph.visible.size);
    empty.querySelector('strong').textContent = payload.busy ? '正在读取提交历史' : '当前方向暂无提交';
    empty.querySelector('span').textContent = payload.busy ? '先显示已加载的真实节点，随后继续补齐。' : '切换方向或读取更多历史后，这里会继续展开。';
    overlay.replaceChildren(); edgesLayer.replaceChildren(); boundsLayer.replaceChildren();
    nodeButtons = new Map(); edgePaths = []; foldButtons = [];
    const visibleHeads = new Set([...graph.effectiveHeads, ...graph.integratingHeads].filter(sha => graph.visible.has(sha)));
    const labelled = new Set([graph.mainHead, selected, ...currentArrivals]);
    for (const sha of [...visibleHeads].sort((a, b) => dateOf(graph.nodes.get(b)) - dateOf(graph.nodes.get(a))).slice(0, 10)) labelled.add(sha);
    for (const edge of graph.edges) {
      if (graph.integratingHeads.size && edge.focusHidden && !world.spine.has(edge.from)) continue;
      const parentGroup = edge.path.map(sha => world.assignment.get(sha)).find(group => group && group !== 'main');
      const color = parentGroup && parentGroup !== 'main' ? safeColor(world.groups.get(parentGroup)?.color) : FALLBACK_COLOR;
      const mainEdge = edge.path.every(sha => world.spine.has(sha)) && edge.path.slice(0, -1).every((sha, index) => parentsOf(graph.nodes.get(sha))[0] === edge.path[index + 1]);
      const arriving = currentArrivals.has(edge.from);
      const integrating = graph.integratingHeads.has(edge.to) || edge.hidden.some(sha => graph.integratingHeads.has(sha));
      const path = svg(document, 'path', { class: `flow-edge${mainEdge ? ' is-main' : ''}${edge.missing || edge.windowed ? ' is-boundary' : ''}${edge.focusHidden ? ' is-history-cut' : ''}${arriving ? ' is-arrival' : ''}${integrating ? ' is-integrating' : ''}`,
        stroke: mainEdge ? MAIN_COLOR : color, 'data-child': edge.from, 'data-parent': edge.to || '', 'data-hidden': edge.hidden.length,
        'data-focus-hidden': edge.focusHidden,
        pathLength: 100, fill: 'none' });
      if (arriving) path.style.animationDelay = arrivalDelay(edge.from);
      applyEdgeVisual(edge, path);
      edgesLayer.append(path); edgePaths.push({ edge, path });
      if (edge.hidden.length && !edge.missing && !edge.windowed && !edge.focusHidden) {
        const fold = element(document, 'button', 'flow-fold'); fold.type = 'button';
        const foldMark = element(document, 'span', 'flow-fold-mark', '⋯'); foldMark.setAttribute('aria-hidden', 'true'); fold.append(foldMark);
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
      const button = element(document, 'button', `flow-node${graph.integratingHeads.has(sha) ? ' is-integrating' : ''}${isMerge ? ' is-merge' : ''}${isMain ? ' is-main-head' : ''}${visibleHeads.has(sha) ? ' is-head' : ''}${arriving ? ' is-arrival' : ''}${arriving && isMerge ? ' is-merge-arrival' : ''}`);
      button.type = 'button'; button.dataset.sha = sha; button.dataset.branch = names[0] || '';
      button.dataset.main = String(isMain);
      button.style.setProperty('--flow-color', world.colors.get(sha) || FALLBACK_COLOR);
      applyNodeVisual(sha, button);
      const message = String(node.message || '').split('\n')[0] || '无提交说明';
      button.setAttribute('aria-label', `${isMerge ? '合并提交' : '提交'} ${sha.slice(0, 7)} ${message}`);
      button.setAttribute('aria-pressed', String(sha === selected));
      button.title = `${names.length ? names.join(' · ') + '\n' : ''}${message}\n${sha.slice(0, 12)}`;
      button.append(element(document, 'span', 'flow-node-aura'), element(document, 'span', 'flow-node-dot'));
      if (arriving) for (const part of button.children) part.style.animationDelay = arrivalDelay(sha);
      if (labelled.has(sha)) {
        const label = isMain ? graph.main : names[0] || message;
        const caption = element(document, 'span', 'flow-node-label');
        const labelTitle = element(document, 'strong', '', label.length > 30 ? label.slice(0, 27) + '…' : label);
        const labelState = element(document, 'span', 'flow-node-state', isMain ? '主线 · 当前'
          : graph.integratingHeads.has(sha) ? '汇入主线' : visibleHeads.has(sha) ? '开发中' : '选中提交');
        caption.append(labelTitle, labelState); button.append(caption);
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
    if (graph.focusHiddenCount) legend.append(element(document, 'span', 'flow-legend-focus', '双斜线：已收起的历史'));
    renderProjection(); notify();
  }

  function update(next) {
    if (disposed) return;
    const nextNodes = next.nodes instanceof Map ? next.nodes : new Map();
    const nextIds = new Set(nextNodes.keys());
    const arrivals = asSet(next.arrivals);
    const now = motionNow();
    const previousActive = new Set(graph?.activeHeads || []), previousMainHead = graph?.mainHead;
    if (next.isInitial || !isMotionAllowed()) clearArrivals();
    else {
      pruneArrivals(nextIds, now);
      if (hadData) for (const sha of arrivals) {
        if (nextIds.has(sha) && !previousIds.has(sha) && !arrivalDeadlines.has(sha)) arrivalDeadlines.set(sha, now + 1800);
      }
      currentArrivals = new Set(arrivalDeadlines.keys());
    }
    payload = { ...next, nodes: nextNodes, refs: next.refs instanceof Map ? next.refs : new Map() };
    const mainArrival = payload.refs.get(payload.main);
    if (currentArrivals.has(mainArrival) && parentsOf(nextNodes.get(mainArrival)).length > 1) {
      const included = traceFlowAncestors([mainArrival], nextNodes).visited;
      currentIntegrations = new Set([...currentIntegrations, ...previousActive].filter(sha => included.has(sha)));
    }
    selected = next.selected || '';
    if (currentArrivals.has(mainArrival) && selected === previousMainHead) selected = mainArrival;
    if (next.mode === '2d' || next.mode === '3d') mode = next.mode;
    if (typeof next.compressed === 'boolean') compressed = next.compressed;
    if (typeof next.focusActive === 'boolean') focusActive = next.focusActive;
    if (typeof next.autoHideInactive === 'boolean') autoHideInactive = next.autoHideInactive;
    if (INACTIVE_OPTIONS.includes(next.inactiveDays)) inactiveDays = next.inactiveDays;
    if (Array.isArray(next.branchRules)) branchRules = copyBranchRules(next.branchRules);
    observeReferences(payload.refs, payload.main, next.isInitial);
    previousIds = nextIds; hadData ||= nextIds.size > 0;
    if (currentArrivals.size) {
      const merges = [...currentArrivals].filter(sha => parentsOf(nextNodes.get(sha)).length > 1).length;
      event.textContent = merges ? '分支汇入主线' : '新的提交正在向前推进';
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
    if (typeof next.focusActive === 'boolean') focusActive = next.focusActive;
    if (typeof next.autoHideInactive === 'boolean') autoHideInactive = next.autoHideInactive;
    if (INACTIVE_OPTIONS.includes(next.inactiveDays)) inactiveDays = next.inactiveDays;
    if (Array.isArray(next.branchRules)) branchRules = copyBranchRules(next.branchRules);
    if (typeof next.yaw === 'number' && Number.isFinite(next.yaw)) yaw = clamp(next.yaw, -65, 65);
    if (typeof next.pitch === 'number' && Number.isFinite(next.pitch)) pitch = clamp(next.pitch, 12, 65);
    if (typeof next.zoom === 'number' && Number.isFinite(next.zoom)) zoom = clamp(next.zoom, 70, 160);
    clearArrivals();
    if (payload) draw();
    else { host.dataset.mode = mode; host.dataset.compressed = String(compressed); host.dataset.focusActive = String(focusActive); host.dataset.autoHideInactive = String(autoHideInactive); host.dataset.inactiveDays = String(inactiveDays); inactiveSelect.value = String(inactiveDays); compressInput.checked = compressed; focusInput.checked = focusActive; autoHideInput.checked = autoHideInactive; cameraInput.disabled = mode === '2d'; cameraInput.value = String(yaw); zoomInput.value = String(zoom); }
  }
  function reset() {
    window.clearTimeout(motionTimer); window.cancelAnimationFrame(frame); frame = 0;
    payload = graph = world = null; previousIds.clear(); clearArrivals(); expanded.clear(); laneOrder.clear(); hadData = false; selected = '';
    branchRules = []; observedActivity.clear(); observedRefs.clear(); hasRefBaseline = false; attentionSignature = '';
    nodeButtons.clear(); edgePaths = []; foldButtons = []; projected.clear();
    overlay.replaceChildren(); edgesLayer.replaceChildren(); boundsLayer.replaceChildren(); plane.replaceChildren(); legend.replaceChildren();
    scene.setAttribute('aria-label', '开发汇合图，等待连接仓库');
    counts.textContent = '等待加载提交'; archive.textContent = ''; focusStatus.textContent = ''; event.textContent = ''; event.classList.remove('visible'); moreButton.hidden = true;
    attentionList.replaceChildren(); attentionSummary.textContent = '分支管理'; attentionDetails.open = false; host.dataset.deferredCount = '0';
    empty.hidden = false; empty.querySelector('strong').textContent = '等待提交生长'; empty.querySelector('span').textContent = '连接仓库后，分支与汇合会沿真实关系出现。';
    hint.textContent = '拖动旋转 · 点击节点查看提交 · 点击省略号展开历史';
  }
  compressInput.onchange = () => { compressed = compressInput.checked; expanded.clear(); clearArrivals(); draw(); };
  focusInput.onchange = () => { focusActive = focusInput.checked; clearArrivals(); draw(); };
  autoHideInput.onchange = () => { autoHideInactive = autoHideInput.checked; clearArrivals(); draw(); };
  inactiveSelect.onchange = () => { const value = Number(inactiveSelect.value); if (INACTIVE_OPTIONS.includes(value)) inactiveDays = value; clearArrivals(); draw(); };
  cameraInput.oninput = () => { yaw = Number(cameraInput.value); scheduleProjection(); notify(); };
  zoomInput.oninput = () => { zoom = Number(zoomInput.value); scheduleProjection(); notify(); };
  fitButton.onclick = () => { yaw = -18; pitch = 34; zoom = 100; scheduleProjection(); notify(); };
  moreButton.onclick = () => { maxNodes = Math.min(2000, maxNodes + 300); clearArrivals(); draw(); };
  let drag = null;
  const pointerDown = e => {
    viewOptions.open = false; attentionDetails.open = false;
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
  return { update, setView, reset, getSettings: () => ({ mode, compressed, focusActive, autoHideInactive, inactiveDays, branchRules: copyBranchRules(branchRules), yaw, pitch, zoom }), getState: viewState,
    destroy() { reset(); disposed = true; resizeObserver?.disconnect(); stage.removeEventListener('pointerdown', pointerDown); stage.removeEventListener('pointermove', pointerMove); stage.removeEventListener('pointerup', pointerUp); stage.removeEventListener('pointercancel', pointerUp); host.replaceChildren(); } };
}
