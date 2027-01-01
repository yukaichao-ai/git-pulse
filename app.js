import { validRepo, normalize, ancestry, topo, layout } from './core.js';
import { createGitHubClient, listBranches, retryDelay, abortError } from './api.js';
import { clusterBranches } from './lexical.js';
import { createFlowView } from './flow.js';
import { createConnectionsUI } from './connections.js';
import { validateDisplayPreferences, VIEW_PREFERENCES_KEY } from './config.js';

const $ = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
let connectionsUI = null;
let viewMode = '3d';
let preferredRepo = '';
let clusteringPreferences = { maxGroups: 10, stopWords: [] };
let applyingSettings = false;
let attentionSignature = '';
let displayPreferenceSignature = '';
let canSaveDisplayPreferences = true;

function freshState() {
  return {
    repo: '', token: '', client: null, main: 'main', refs: new Map(), nodes: new Map(), pages: new Map(),
    events: [], filter: 'all', branch: '', selected: '', limit: 260, changes: 0, updated: null,
    quota: 'API —', busy: false, demo: false, paused: false, controller: null, timer: null, demoTimer: null,
    initial: false, hydrated: false, failed: new Set(), failedAt: new Map(), expanded: new Set(['main']), arrivals: new Set(),
    failureCount: 0, nextAllowedAt: 0, minPoll: 0, authConnecting: false, historyTrimmed: false, graphSignature: '', graphHint: '',
    clusters: null, clusterKey: '',
  };
}
const state = { ...freshState(), session: 0 };
const flowView = createFlowView($('flowViewport'), {
  onSelect: sha => {
    if (!state.nodes.has(sha)) return;
    state.selected = sha;
    setInspector(true);
    renderDetail();
  },
  onStateChange: snapshot => {
    rememberDisplayPreferenceChange();
    if (!applyingSettings && state.client && !state.authConnecting) {
      const { focusActive, autoHideInactive, inactivityMode, manualInactiveMinutes, branchRules, compressed } = flowView.getSettings();
      const signature = JSON.stringify([state.repo, focusActive, autoHideInactive, inactivityMode, manualInactiveMinutes, branchRules, compressed]);
      if (signature !== attentionSignature) {
        if (connectionsUI?.saveCurrentSettings(currentSettings())) attentionSignature = signature;
      }
    }
    // A focus window can move past the previous selection after a merge.
    // Keep the inspector aligned with the node actually shown in that window.
    if (typeof snapshot.selected !== 'string' || snapshot.selected === state.selected) return;
    if (snapshot.selected && !state.nodes.has(snapshot.selected)) return;
    state.selected = snapshot.selected;
    renderDetail();
  },
});

function setInspector(open) {
  document.body.dataset.inspector = String(open);
  $('inspectorToggle')?.setAttribute('aria-expanded', String(open));
}

function displayPreferences() {
  const { compressed, focusActive, autoHideInactive, inactivityMode, manualInactiveMinutes } = flowView.getSettings();
  return validateDisplayPreferences({ version: 1, compressed, focusActive, autoHideInactive, inactivityMode, manualInactiveMinutes });
}
function loadDisplayPreferences() {
  try {
    const raw = window.localStorage.getItem(VIEW_PREFERENCES_KEY);
    if (raw !== null) {
      if (raw.length > 4096) throw new Error('Invalid display preferences');
      const { version, ...preferences } = validateDisplayPreferences(JSON.parse(raw));
      flowView.setView(preferences);
    }
  } catch { canSaveDisplayPreferences = false; }
  displayPreferenceSignature = JSON.stringify(displayPreferences());
}
function rememberDisplayPreferenceChange() {
  const signature = JSON.stringify(displayPreferences());
  if (signature === displayPreferenceSignature) return;
  displayPreferenceSignature = signature;
  if (applyingSettings || !canSaveDisplayPreferences) return;
  try { window.localStorage.setItem(VIEW_PREFERENCES_KEY, signature); }
  catch { canSaveDisplayPreferences = false; }
}

function updateClusters() {
  const key = JSON.stringify([state.repo, state.main, [...state.refs], state.nodes.size, clusteringPreferences]);
  if (state.clusterKey === key && state.clusters) return;
  state.clusters = clusterBranches({ refs: state.refs, nodes: state.nodes, main: state.main, previous: state.clusters, ...clusteringPreferences });
  state.clusterKey = key;
  if (state.filter !== 'all' && !state.clusters.groups.some(group => group.id === state.filter)) state.filter = 'all';
}
function branchGroup(name) {
  const id = state.clusters?.byBranch.get(name) || (name === state.main ? 'main' : 'other');
  return state.clusters?.groups.find(group => group.id === id) || { id, label: id === 'main' ? '主线' : '待归类', color: '#94a3b8' };
}
function selectedHeads() {
  return [...state.refs].filter(([name]) => state.branch ? name === state.branch : state.filter === 'all' || branchGroup(name).id === state.filter).map(([, sha]) => sha);
}

function html(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function svg(tag, attributes) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}
function status(text, className = '') {
  const host = $('connection');
  host.className = 'status ' + className;
  host.replaceChildren(html('i'), document.createTextNode(text));
}
const connected = () => Boolean(state.client || state.demo);
const fmt = value => value.toLocaleString('zh-CN');
function age(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 1000));
  if (!Number.isFinite(seconds)) return '时间未知';
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}
function assertSession(id) {
  if (id !== state.session || state.controller?.signal.aborted) throw abortError();
}
function clearAuthFields() {
  $('token').value = '';
  $('password').value = '';
}
function reset({ invalidateAuth = true, clearCredentials = true } = {}) {
  setInspector(false);
  flowView.reset();
  attentionSignature = '';
  state.controller?.abort();
  clearTimeout(state.timer);
  clearTimeout(state.demoTimer);
  const session = state.session + 1;
  Object.assign(state, freshState(), { session });
  if (invalidateAuth) connectionsUI?.lock();
  if (clearCredentials) clearAuthFields();
  $('branchSearch').value = '';
  $('repoTitle').textContent = '让每一条分支，都清晰可见';
  $('subtitle').textContent = '真实 Git 提交拓扑 · 并行工作流 · 浏览器独立认证';
  $('updated').textContent = '等待连接';
  status('未连接');
  render();
}

function pollInterval() {
  const selected = Math.max(15, Number($('interval').value) || 15) * 1000;
  return Math.max(selected, state.minPoll, state.token ? 0 : 60000, document.hidden ? 60000 : 0);
}
function schedule(delay = pollInterval()) {
  clearTimeout(state.timer);
  state.timer = null;
  if (!state.client || state.paused || !Number.isFinite(delay)) return;
  const id = state.session;
  const wait = Math.max(delay, pollInterval(), state.nextAllowedAt - Date.now(), 0);
  state.timer = setTimeout(() => sync(id), Math.min(wait, 2147483647));
}
function onRate(rate) {
  if (rate.remaining !== null) state.quota = `API ${rate.remaining} / ${rate.limit ?? '?'}${state.token ? '' : ' · 匿名'}`;
  if (rate.pollInterval) state.minPoll = Math.max(state.minPoll, rate.pollInterval);
  $('quota').textContent = state.quota;
}
function rememberEvent(type, branch, sha) {
  state.events.unshift({ type, branch, sha, at: new Date().toISOString() });
  state.events.length = Math.min(150, state.events.length);
}
function compareRefs(refs) {
  let changes = 0;
  if (state.initial) {
    for (const [branch, sha] of refs) {
      if (!state.refs.has(branch)) { rememberEvent('新增分支', branch, sha); changes++; }
      else if (state.refs.get(branch) !== sha) { rememberEvent('分支更新', branch, sha); changes++; }
    }
    for (const [branch, sha] of state.refs) {
      if (!refs.has(branch)) { rememberEvent('分支删除', branch, sha); changes++; }
    }
  }
  state.refs = refs;
  state.changes = changes;
  state.initial = true;
  const activeHeads = new Set(refs.values());
  for (const sha of state.failed) if (!activeHeads.has(sha)) { state.failed.delete(sha); state.failedAt.delete(sha); }
  if (state.branch && !refs.has(state.branch)) state.branch = '';
}
async function fetchHistory(sha, id, depth = 35, receivedHeads = null) {
  if (!/^[a-f0-9]{40,64}$/i.test(sha)) throw new Error('无法识别的提交 SHA');
  const response = await state.client.request(`/commits?sha=${encodeURIComponent(sha)}&per_page=${depth}`);
  assertSession(id);
  if (!Array.isArray(response.data)) throw new Error('无法识别的提交历史');
  for (const commit of response.data) {
    if (!/^[a-f0-9]{40,64}$/i.test(commit.sha || '')) continue;
    const node = normalize(commit);
    // Only newly observed ref heads trigger live animation; historical backfill
    // and opening an older window must not look like new development.
    if (receivedHeads?.has(node.sha) && !state.nodes.has(node.sha)) state.arrivals.add(node.sha);
    state.nodes.set(node.sha, node);
  }
  state.failed.delete(sha);
  state.failedAt.delete(sha);
}
function trimHistory() {
  if (state.nodes.size <= 15000) return;
  const keep = new Set([...state.refs.values(), state.selected]);
  const latest = [...state.nodes.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  for (const node of latest.slice(0, 12000)) keep.add(node.sha);
  for (const sha of state.nodes.keys()) if (!keep.has(sha)) state.nodes.delete(sha);
  state.historyTrimmed = true;
}

async function sync(id = state.session, manual = false, preloadedRefs = null) {
  if (!state.client || state.authConnecting || state.busy || id !== state.session || (state.paused && !manual)) return;
  if (Date.now() < state.nextAllowedAt) {
    status('等待 GitHub 配额恢复', 'warn');
    schedule(state.nextAllowedAt - Date.now());
    return;
  }
  clearTimeout(state.timer);
  state.busy = true;
  status('正在同步', 'syncing');
  renderControls();
  let delay = pollInterval();
  try {
    const refs = preloadedRefs || await listBranches(state.client, state.pages);
    assertSession(id);
    const previousRefs = new Map(state.refs);
    compareRefs(refs);
    const receivedHeads = new Set(state.hydrated ? [...refs].filter(([name, sha]) => previousRefs.get(name) !== sha && !state.nodes.has(sha)).map(([, sha]) => sha) : []);
    const entries = [...refs].sort(([a], [b]) => a === state.main ? -1 : b === state.main ? 1 : b.localeCompare(a, undefined, { numeric: true }));
    const pending = [...new Set(entries.map(([, sha]) => sha))].filter(sha => (!state.nodes.has(sha) || state.failed.has(sha)) && Date.now() >= (state.failedAt.get(sha) || 0));
    // Sequential reads avoid secondary limits and keep cancellation immediate.
    let completed = 0;
    for (const sha of pending) {
      assertSession(id);
      // A preceding history response may already contain this branch head.
      if (state.nodes.has(sha) && !state.failed.has(sha)) { completed++; continue; }
      try { await fetchHistory(sha, id, refs.get(state.main) === sha ? 100 : 35, receivedHeads); }
      catch (error) {
        if (error.name === 'AbortError' || ![404, 409].includes(error.http)) throw error;
        state.failed.add(sha);
        state.failedAt.set(sha, Date.now() + 300000);
      }
      if (++completed === 1 || completed % 5 === 0) {
        status(`读取历史 ${completed} / ${pending.length}`, 'syncing');
        render();
      }
    }
    assertSession(id);
    state.hydrated = true;
    state.updated = new Date();
    state.failureCount = 0;
    state.nextAllowedAt = 0;
    trimHistory();
    status(state.paused ? '监控已暂停' : state.failed.size ? '部分历史未载入' : state.token ? '已连接 · 自动同步' : '公开仓库 · 匿名连接', state.paused || state.failed.size ? 'warn' : 'live');
    render();
  } catch (error) {
    if (id !== state.session || error.name === 'AbortError') return;
    state.failureCount++;
    delay = retryDelay(error, { interval: pollInterval(), failures: state.failureCount });
    if (!Number.isFinite(delay)) {
      state.paused = true;
      status(error.http === 401 ? '需要重新认证' : '读取已暂停', 'warn');
    } else {
      state.nextAllowedAt = Date.now() + delay;
      status(error.rateLimited ? '等待配额恢复' : '连接中断 · 等待重试', 'warn');
    }
    $('graphHint').textContent = error.message;
  } finally {
    if (id === state.session) {
      state.busy = false;
      renderControls();
      schedule(delay);
    }
  }
}

async function connect(repo, token = '') {
  const safeRepo = validRepo(repo);
  if (!safeRepo) throw new Error('仓库应为 owner/repository');
  token = token.trim();
  if (token.length > 8192) throw new Error('Token 长度异常');
  // Keep the form available for a failed connection retry. Never restore a
  // captured credential later: closing or locking must clear it permanently.
  reset({ invalidateAuth: false, clearCredentials: false });
  const id = state.session;
  state.repo = decodeURIComponent(safeRepo);
  state.token = token;
  state.controller = new AbortController();
  state.authConnecting = true;
  state.client = createGitHubClient({
    repo: state.repo, token, signal: state.controller.signal,
    isCurrent: () => id === state.session, onRate,
  });
  status('正在验证连接', 'syncing');
  renderControls();
  try {
    const response = await state.client.request();
    assertSession(id);
    state.main = response.data.default_branch || 'main';
    // Confirm Contents permission before persisting credentials.
    const refs = await listBranches(state.client, state.pages);
    assertSession(id);
    state.refs = refs;
    state.initial = true;
    state.authConnecting = false;
    $('repoTitle').textContent = response.data.full_name || state.repo;
    $('subtitle').textContent = `${response.data.private ? '私有仓库' : '公开仓库'} · ${token ? '浏览器独立认证' : '匿名只读连接'} · 数据直连 GitHub`;
    render();
    preferredRepo = state.repo;
    void sync(id, false, refs);
    return { repo: state.repo };
  } catch (error) {
    if (id === state.session) reset({ invalidateAuth: false, clearCredentials: false });
    throw error;
  }
}

function renderControls() {
  const active = connected();
  $('refresh').disabled = !state.client || state.authConnecting || state.busy || Date.now() < state.nextAllowedAt;
  $('lock').disabled = false;
  $('all').disabled = !active;
  $('more').disabled = !active || state.authConnecting || state.busy || Date.now() < state.nextAllowedAt;
  $('settings').textContent = active ? '连接设置' : '连接仓库';
  $('quota').textContent = state.quota;
  if ($('pause')) {
    $('pause').disabled = !active || state.authConnecting;
    $('pause').textContent = state.paused ? '继续监控' : '暂停监控';
    $('pause').setAttribute('aria-pressed', String(state.paused));
  }
  if ($('demoBadge')) $('demoBadge').hidden = !state.demo;
  document.body.dataset.mode = state.demo ? 'demo' : state.client ? 'live' : 'disconnected';
  document.body.dataset.paused = String(state.paused);
  document.body.dataset.busy = String(state.busy);
}

function renderGroups() {
  const query = $('branchSearch').value.trim().toLowerCase();
  const groups = (state.clusters?.groups || []).map(group => ({ ...group, branches: group.branches.filter(branch => branch.name.toLowerCase().includes(query)) }));
  $('groupMethod').textContent = state.refs.size ? '按词语聚类' : '按仓库词语自动归组';
  const fragment = document.createDocumentFragment();
  let count = 0;
  for (const { id: key, label: name, color, keywords = [], branches } of groups) {
    if (!branches.length) continue;
    count += branches.length;
    branches.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    const block = html('div', 'group');
    block.dataset.group = key;
    const button = html('button', 'gtitle' + (state.filter === key && !state.branch ? ' active' : ''));
    button.title = keywords.length ? `代表词：${keywords.join(' · ')}` : name;
    const dot = html('i', 'dot');
    dot.style.setProperty('--dot', color);
    button.setAttribute('aria-expanded', String(state.expanded.has(key) || Boolean(query)));
    button.append(dot, html('span', '', name), html('span', 'count', state.expanded.has(key) ? '⌄' : '›'));
    button.onclick = () => {
      state.filter = key;
      state.branch = '';
      state.selected = '';
      state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
      state.limit = 260;
      render();
      $('graphViewport').scrollTop = 0;
    };
    block.append(button);
    if (state.expanded.has(key) || query) {
      for (const branch of branches) {
        const item = html('button', 'branch' + (state.branch === branch.name ? ' active' : ''), branch.name);
        item.title = branch.name + ' · ' + branch.sha.slice(0, 7);
        item.onclick = () => {
          state.filter = key;
          state.branch = branch.name;
          state.selected = '';
          state.limit = 260;
          render();
          $('graphViewport').scrollTop = 0;
        };
        block.append(item);
      }
    }
    fragment.append(block);
  }
  if (!count) fragment.append(html('p', 'muted group-empty', query ? '没有匹配的分支' : connected() ? '仓库尚无分支' : '连接后显示分支方向'));
  $('groups').replaceChildren(fragment);
}

function renderStats() {
  const nodes = [...state.nodes.values()];
  const values = [state.refs.size, nodes.length, nodes.filter(node => node.parents.length > 1).length, nodes.filter(node => Date.parse(node.date) > Date.now() - 3600000).length, state.changes];
  ['branches', 'commits', 'merges', 'recent', 'changes'].forEach((id, index) => {
    $(id).textContent = connected() ? fmt(values[index]) : '—';
    $(id).dataset.value = connected() ? String(values[index]) : '';
  });
  if (state.demo) $('updated').textContent = state.paused ? '模拟演示已暂停' : '模拟演示 · 每 6 秒更新';
  else if (state.updated) $('updated').textContent = `最后同步 ${state.updated.toLocaleTimeString('zh-CN', { hour12: false })}`;
  else if (state.client) $('updated').textContent = state.authConnecting ? '验证连接中' : '首次读取历史';
}

function currentOrder() {
  return topo(state.nodes, ancestry(selectedHeads(), state.nodes));
}

function renderGraph() {
  const active = connected();
  const spatial = active && viewMode !== 'history';
  document.body.classList.toggle('spatial-view', spatial);
  $('flowViewport').hidden = !spatial;
  $('graphViewport').hidden = spatial;
  document.body.dataset.view = viewMode;
  for (const [id, mode] of [['view3d', '3d'], ['view2d', '2d'], ['viewHistory', 'history']]) $(id).setAttribute('aria-pressed', String(viewMode === mode));
  $('graphTitle').textContent = viewMode === 'history' ? '提交明细' : '开发现场';
  $('empty').hidden = active;
  $('graph').hidden = !active;
  if (!active) {
    $('graph').replaceChildren();
    $('graphCount').textContent = '0';
    $('graphHint').textContent = '等待连接 · 提交由新到旧排列';
    return;
  }
  if (spatial) {
    $('graph').hidden = true;
    $('graph').replaceChildren();
    state.graphSignature = '';
    if (!state.selected || !state.nodes.has(state.selected)) state.selected = state.branch ? state.refs.get(state.branch) : state.filter === 'all' ? state.refs.get(state.main) : selectedHeads()[0];
    flowView.update({
      nodes: state.nodes, refs: state.refs, main: state.main,
      groups: state.clusters?.groups || [], byBranch: state.clusters?.byBranch || new Map(),
      selected: state.selected, arrivals: state.arrivals, isInitial: !state.hydrated,
      filterHeads: state.filter === 'all' && !state.branch ? undefined : selectedHeads(),
      busy: state.busy, demo: state.demo, mode: viewMode,
    });
    $('graphCount').textContent = `${fmt(state.nodes.size)} 提交`;
    const scope = state.branch || (state.filter === 'all' ? '全部词语分组' : state.clusters?.groups.find(group => group.id === state.filter)?.label || '当前分组');
    $('graphHint').textContent = `${scope} · ${state.demo ? '合成事件演示' : !state.hydrated ? '首次加载历史' : '新观察到的分支更新触发动画'}`;
    return;
  }
  const viewport = $('graphViewport');
  const scrollTop = viewport.scrollTop;
  const scrollLeft = viewport.scrollLeft;
  const previousRows = [...$('graph').querySelectorAll('.commitrow')];
  const anchorIndex = Math.floor(scrollTop / 45);
  const anchorSha = previousRows[anchorIndex]?.dataset.sha;
  const full = currentOrder();
  const order = full.slice(0, state.limit);
  if (!state.selected || !state.nodes.has(state.selected)) state.selected = order[0] || '';
  const signature = JSON.stringify([state.filter, state.branch, state.limit, state.selected, full.length, order, [...state.refs], state.clusters?.signature]);
  if (order.length && signature === state.graphSignature && $('graph').firstElementChild) {
    for (const row of previousRows) {
      const time = row.querySelector('.rowtime');
      if (time) time.textContent = age(state.nodes.get(row.dataset.sha)?.date);
    }
    $('graphHint').textContent = state.graphHint;
    return;
  }
  state.graphSignature = signature;
  const labels = new Map();
  const colors = new Map();
  for (const [name, sha] of state.refs) {
    if (!labels.has(sha)) labels.set(sha, []);
    labels.get(sha).push(name);
    if (!colors.has(sha) || name === state.main) colors.set(sha, branchGroup(name).color);
  }
  const graph = layout(state.nodes, order, colors);
  const width = Math.max(90, graph.lanes * 22 + 40);
  const rowHeight = 45;
  const root = html('div', 'gitgraph');
  const canvas = svg('svg', { class: 'graphsvg', width, height: order.length * rowHeight, viewBox: `0 0 ${width} ${order.length * rowHeight}`, 'aria-hidden': 'true' });
  const xy = position => [24 + position.lane * 22, position.row * rowHeight + rowHeight / 2];
  for (const edge of graph.edges) {
    const [x, y] = xy(graph.positions.get(edge.from));
    const attributes = {
      class: 'graph-edge' + (edge.missing ? ' boundary' : '') + (state.arrivals.has(edge.from) ? ' is-new' : ''),
      'data-edge': `${edge.from}:${edge.to}`, stroke: edge.color, 'stroke-width': 1.7, fill: 'none', pathLength: 100,
    };
    if (edge.missing) {
      canvas.append(svg('path', { ...attributes, d: `M ${x} ${y} V ${y + 19}`, 'stroke-dasharray': '3 4', opacity: .45 }));
    } else {
      const [targetX, targetY] = xy(graph.positions.get(edge.to));
      const bend = Math.min(27, (targetY - y) * .5);
      const path = x === targetX ? `M ${x} ${y} V ${targetY}` : `M ${x} ${y} C ${x} ${y + bend}, ${targetX} ${targetY - bend}, ${targetX} ${targetY}`;
      canvas.append(svg('path', { ...attributes, d: path, opacity: .76 }));
    }
  }
  for (const sha of order) {
    const position = graph.positions.get(sha);
    const [x, y] = xy(position);
    const node = state.nodes.get(sha);
    const isHead = labels.has(sha);
    const isMerge = node.parents.length > 1;
    const nodeGroup = svg('g', { class: `graph-node${isHead ? ' is-head' : ''}${isMerge ? ' is-merge' : ''}${state.arrivals.has(sha) ? ' is-new' : ''}`, 'data-sha': sha });
    if (isHead) nodeGroup.append(svg('circle', { class: 'node-halo', cx: x, cy: y, r: 9, fill: position.color, opacity: .13 }));
    if (isMerge) nodeGroup.append(svg('rect', { x: x - 4, y: y - 4, width: 8, height: 8, rx: 1.4, transform: `rotate(45 ${x} ${y})`, fill: '#101422', stroke: position.color, 'stroke-width': 2 }));
    else nodeGroup.append(svg('circle', { cx: x, cy: y, r: 4.2, fill: isHead ? position.color : '#101422', stroke: position.color, 'stroke-width': 2 }));
    canvas.append(nodeGroup);
    const row = html('button', 'commitrow' + (state.selected === sha ? ' selected' : '') + (state.arrivals.has(sha) ? ' is-new' : ''));
    row.dataset.sha = sha;
    row.dataset.group = labels.has(sha) ? branchGroup(labels.get(sha)[0]).id : 'other';
    row.title = node.message.split('\n')[0];
    row.setAttribute('aria-pressed', String(state.selected === sha));
    const gap = html('span', 'graphspace');
    gap.style.width = width + 'px';
    const badges = html('span', 'labels');
    const names = (labels.get(sha) || []).sort((a, b) => a === state.main ? -1 : b === state.main ? 1 : a.localeCompare(b));
    for (const name of names.slice(0, 2)) badges.append(html('span', 'ref' + (name === state.main ? ' main' : ''), name));
    if (names.length > 2) badges.append(html('span', 'ref', `+${names.length - 2}`));
    row.append(gap, html('span', 'sha', sha.slice(0, 7)), badges, html('span', 'message', node.message.split('\n')[0] || '(无提交说明)'), html('span', 'rowtime', age(node.date)));
    row.onclick = () => {
      state.selected = sha;
      const previous = root.querySelector('.selected');
      previous?.classList.remove('selected');
      previous?.setAttribute('aria-pressed', 'false');
      row.classList.add('selected');
      row.setAttribute('aria-pressed', 'true');
      renderDetail();
      document.dispatchEvent(new CustomEvent('gitpulse:select', { detail: { sha } }));
    };
    root.append(row);
  }
  root.prepend(canvas);
  if (!order.length) {
    const empty = html('div', 'empty');
    const waiting = state.busy && state.refs.size > 0;
    empty.append(html('h3', '', waiting ? '正在读取提交历史' : state.refs.size ? '此方向暂无已载入提交' : '仓库尚无提交'), html('p', 'muted', waiting ? '提交节点会按真实父子关系逐步出现。' : state.refs.size ? '可以切换其他方向，或手动同步重试。' : '推送第一个提交后，这里会出现分支图。'));
    root.append(empty);
  }
  $('graph').replaceChildren(root);
  const anchor = anchorSha ? order.indexOf(anchorSha) : -1;
  viewport.scrollTop = scrollTop > 5 && anchor >= 0 ? anchor * 45 + scrollTop % 45 : scrollTop;
  viewport.scrollLeft = scrollLeft;
  $('graphCount').textContent = `${fmt(order.length)} / ${fmt(full.length)}`;
  const missing = graph.edges.filter(edge => edge.missing).length;
  const scope = state.branch || (state.filter === 'all' ? '全部方向' : state.clusters?.groups.find(group => group.id === state.filter)?.label || '当前分组');
  state.graphHint = `${scope} · ${missing} 条未展开边界${state.historyTrimmed ? ' · 较早缓存已裁剪' : ''}`;
  $('graphHint').textContent = state.graphHint;
}

function renderDetail() {
  const host = $('detail');
  const node = state.nodes.get(state.selected);
  if (!node) { host.replaceChildren(html('p', 'muted', '选择一个提交，查看它从哪里来、走向哪里。')); return; }
  const add = (key, value) => {
    const row = html('div', 'keyval');
    row.append(html('label', '', key), html('span', '', value));
    host.append(row);
  };
  host.dataset.sha = node.sha;
  host.replaceChildren(html('div', 'eyebrow', node.parents.length > 1 ? 'MERGE COMMIT · 合并' : 'COMMIT · 提交'), html('h3', '', node.message || '(无提交说明)'));
  add('SHA', node.sha);
  add('作者', node.author);
  add('提交时间', Number.isFinite(Date.parse(node.date)) ? new Date(node.date).toLocaleString('zh-CN', { hour12: false }) : '时间未知');
  add('父提交', node.parents.length ? node.parents.map(sha => sha.slice(0, 12) + (state.nodes.has(sha) ? '' : ' · 未载入')).join('\n') : '根提交');
  add('引用分支', [...state.refs].filter(([, sha]) => sha === node.sha).map(([name]) => name).join('\n') || '无分支直接指向');
  if (state.demo) host.append(html('p', 'muted', '当前为合成演示数据。连接仓库后将显示实际提交。'));
  if (state.repo && !state.demo) {
    const link = html('a', 'commit-link', '在 GitHub 查看提交 ↗');
    link.href = `https://github.com/${state.repo}/commit/${encodeURIComponent(node.sha)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    host.append(link);
  }
}
function renderEvents() {
  const host = $('events');
  if (!state.events.length) { host.replaceChildren(html('p', 'muted', '连接后开始记录本次会话的远端变动。')); return; }
  host.replaceChildren(...state.events.map((event, index) => {
    const row = html('div', 'evt' + (index === 0 && state.arrivals.has(event.sha) ? ' is-new' : ''));
    row.dataset.sha = event.sha;
    row.dataset.group = branchGroup(event.branch).id;
    row.append(html('b', '', event.type), html('span', 'event-branch', event.branch), html('small', '', `${event.sha.slice(0, 7)} · ${age(event.at)}`));
    return row;
  }));
}
function render() {
  updateClusters();
  renderControls();
  renderStats();
  renderGroups();
  renderGraph();
  renderDetail();
  renderEvents();
  document.dispatchEvent(new CustomEvent('gitpulse:render', { detail: {
    mode: state.demo ? 'demo' : state.client ? 'live' : 'disconnected',
    newCommits: [...state.arrivals], branches: state.refs.size, commits: state.nodes.size,
    merges: [...state.nodes.values()].filter(node => node.parents.length > 1).length, paused: state.paused,
  } }));
  state.arrivals.clear();
}

async function more() {
  if (state.busy || Date.now() < state.nextAllowedAt) return;
  const order = currentOrder();
  if (order.length > state.limit) { state.limit += 260; renderGraph(); return; }
  if (!state.client) { $('graphHint').textContent = '已显示全部模拟历史'; return; }
  const missing = [...new Set(order.flatMap(sha => state.nodes.get(sha).parents).filter(sha => !state.nodes.has(sha)))].slice(0, 8);
  if (!missing.length) { $('graphHint').textContent = '当前可达历史已载入，无更多父提交'; return; }
  const id = state.session;
  clearTimeout(state.timer);
  state.busy = true;
  status('正在展开更早历史', 'syncing');
  renderControls();
  let delay = pollInterval();
  try {
    for (const sha of missing) await fetchHistory(sha, id, 100);
    assertSession(id);
    state.limit += 260;
    status(state.paused ? '监控已暂停' : '已连接 · 自动同步', state.paused ? 'warn' : 'live');
    render();
  } catch (error) {
    if (id !== state.session || error.name === 'AbortError') return;
    delay = retryDelay(error, { interval: pollInterval(), failures: ++state.failureCount });
    if (Number.isFinite(delay)) state.nextAllowedAt = Date.now() + delay;
    else state.paused = true;
    status('历史加载暂停', 'warn');
    $('graphHint').textContent = error.message;
  } finally {
    if (id === state.session) { state.busy = false; renderControls(); schedule(delay); }
  }
}

function togglePause() {
  if (!connected()) return;
  state.paused = !state.paused;
  clearTimeout(state.timer);
  clearTimeout(state.demoTimer);
  status(state.paused ? state.busy ? '本轮完成后暂停' : '监控已暂停' : state.demo ? '模拟演示 · 自动更新' : '已恢复自动同步', state.paused || state.demo ? 'warn' : 'live');
  renderControls();
  renderStats();
  if (!state.paused) {
    if (state.demo) scheduleDemo();
    else sync();
  }
  document.dispatchEvent(new CustomEvent('gitpulse:pause', { detail: { paused: state.paused } }));
}

let demoSequence = 0;
let demoStep = 0;
let demoMain = '';
const demoHeads = new Map();
const demoGroups = ['cam', 'disp', 'eth', 'power'];
function demoNode(message, parents, minutesAgo, author) {
  const sha = (++demoSequence).toString(16).padStart(7, '0') + 'd'.repeat(33);
  state.nodes.set(sha, { sha, parents, message, author, date: new Date(Date.now() - minutesAgo * 60000).toISOString() });
  return sha;
}
function scheduleDemo() {
  clearTimeout(state.demoTimer);
  if (!state.demo || state.paused || document.hidden) return;
  const id = state.session;
  state.demoTimer = setTimeout(() => {
    if (id !== state.session || !state.demo || state.paused) return;
    let sha;
    let branch;
    if (demoStep % 5 === 4) {
      branch = 'main';
      sha = demoNode('将评审通过的并行工作汇入主线', [demoMain, ...demoHeads.values()], 0, '模拟 · 集成工作流');
      demoMain = sha;
      demoHeads.clear();
      rememberEvent('模拟合并', branch, sha);
    } else {
      const group = demoGroups[demoStep % 5];
      branch = `demo/live-${group}`;
      const messages = { cam: 'CAM · 更新差分布线检查点', disp: 'DISP · 完成显示接口局部逃线', eth: 'ETH · 更新网络接口时序约束', power: 'POWER · 优化电源去耦布局' };
      sha = demoNode(messages[group], [demoHeads.get(group) || demoMain], 0, `模拟 · ${group.toUpperCase()} 工作流`);
      demoHeads.set(group, sha);
      rememberEvent('模拟提交', branch, sha);
    }
    state.refs.set(branch, sha);
    state.arrivals.add(sha);
    state.changes = 1;
    demoStep++;
    trimHistory();
    render();
    scheduleDemo();
  }, 6000);
}
function demo() {
  reset();
  state.demo = true;
  state.initial = true;
  state.hydrated = true;
  demoSequence = 0;
  demoStep = 0;
  demoHeads.clear();
  $('repoTitle').textContent = 'demo / engineering-board';
  $('subtitle').textContent = '模拟演示 · 并行工作流 · 不代表任何真实仓库或模型状态';
  status('模拟演示 · 自动更新', 'warn');
  let main = demoNode('建立硬件工程基线', [], 95, '模拟 · 集成工作流');
  let storageBase = main;
  for (let round = 1; round <= 5; round++) {
    const minutes = 88 - round * 14;
    const heads = demoGroups.map((group, index) => {
      const titles = ['相机接口布线检查点', '显示链路逃线与偏置', '以太网接口长度约束', '电源去耦布局与回流'];
      let sha = main;
      for (let step = 1; step <= 3; step++) sha = demoNode(`${group.toUpperCase()} · ${titles[index]} · ${step}/3`, [sha], minutes - index - step * .3, `模拟 · ${group.toUpperCase()} 工作流`);
      state.refs.set(`demo/r${round}-${group}`, sha);
      return sha;
    });
    main = demoNode(`R${round} · 合并摄像头与显示工作流`, [main, heads[0], heads[1]], minutes - 5, '模拟 · 集成工作流');
    main = demoNode(`R${round} · 合并网络与电源工作流`, [main, heads[2], heads[3]], minutes - 7, '模拟 · 集成工作流');
    if (round === 4) storageBase = main;
  }
  state.refs.set('main', main);
  const memory = demoNode('MEM · 存储接口等待集成评审', [storageBase], 3, '模拟 · 存储工作流');
  state.refs.set('demo/storage', memory);
  demoHeads.set('storage', memory);
  const initialWork = { cam: '相机接口的差分布线', disp: '显示接口的逃线检查', eth: '网络链路的时序约束', power: '电源布局的去耦优化' };
  for (const group of demoGroups) {
    let head = main;
    for (let step = 0; step < 2; step++) head = demoNode(`${group.toUpperCase()} · ${initialWork[group]}`, [head], 2 - step, `模拟 · ${group.toUpperCase()} 工作流`);
    demoHeads.set(group, head); state.refs.set(`demo/live-${group}`, head);
  }
  state.selected = main;
  state.quota = 'API — · 模拟数据';
  state.expanded = new Set(['main']);
  state.events = [
    { type: '模拟分支', branch: 'demo/storage', sha: memory, at: new Date(Date.now() - 180000).toISOString() },
    { type: '模拟合并', branch: 'main', sha: main, at: state.nodes.get(main).date },
  ];
  state.changes = 1;
  demoMain = main;
  render();
  scheduleDemo();
}

function currentSettings() {
  const { mode, ...flow } = flowView.getSettings();
  return { view: viewMode, interval: Number($('interval').value), clustering: { ...clusteringPreferences, stopWords: [...clusteringPreferences.stopWords] }, flow };
}
function applySettings(settings) {
  viewMode = settings.view;
  $('interval').value = String(settings.interval);
  clusteringPreferences = { maxGroups: settings.clustering.maxGroups, stopWords: [...settings.clustering.stopWords] };
  applyingSettings = true;
  try { flowView.setView({ ...settings.flow, mode: viewMode === 'history' ? '3d' : viewMode }); }
  finally { applyingSettings = false; }
  attentionSignature = JSON.stringify([state.repo, settings.flow.focusActive, settings.flow.autoHideInactive, settings.flow.inactivityMode, settings.flow.manualInactiveMinutes, settings.flow.branchRules, settings.flow.compressed]);
  displayPreferenceSignature = JSON.stringify(displayPreferences());
  state.clusterKey = '';
  state.graphSignature = '';
  render();
  if (state.client && !state.busy) schedule();
}
connectionsUI = createConnectionsUI({
  host: $('savedConnections'),
  onConnect: ({ repo, token }) => connect(repo, token),
  onDisconnect: () => reset({ invalidateAuth: false, clearCredentials: false }),
  getConnection: () => ({ repo: state.repo || preferredRepo, token: state.token, connected: Boolean(state.client) }),
  getSettings: currentSettings,
  applySettings,
});
$('settings').onclick = () => connectionsUI.open();
$('emptyConnect').onclick = () => connectionsUI.open();
$('shareSettings').onclick = () => connectionsUI.openShare();
for (const [id, mode] of [['view3d', '3d'], ['view2d', '2d'], ['viewHistory', 'history']]) $(id).onclick = () => {
  viewMode = mode;
  state.graphSignature = '';
  render();
};
$('lock').onclick = () => reset();
$('refresh').onclick = () => sync(state.session, true);
$('inspectorToggle').onclick = () => setInspector(document.body.dataset.inspector !== 'true');
$('demo').onclick = demo;
$('branchSearch').oninput = renderGroups;
$('all').onclick = () => {
  state.filter = 'all'; state.branch = ''; state.limit = 260;
  render(); $('graphViewport').scrollTop = 0;
};
$('more').onclick = more;
if ($('pause')) $('pause').onclick = togglePause;
$('interval').onchange = () => { if (state.client && !state.busy) schedule(); };
document.addEventListener('visibilitychange', () => {
  if (state.demo) { scheduleDemo(); return; }
  if (!state.client || state.paused || state.busy) return;
  if (!document.hidden && (!state.updated || Date.now() - state.updated.getTime() >= pollInterval())) sync();
  else schedule();
});
window.addEventListener('pagehide', () => {
  connectionsUI.lock();
  flowView.reset();
  state.controller?.abort();
  clearTimeout(state.timer);
  clearTimeout(state.demoTimer);
  state.token = '';
  state.client = null;
  state.session++;
});
window.addEventListener('pageshow', event => { if (event.persisted) reset(); });
loadDisplayPreferences();
render();
if (new URLSearchParams(location.search).get('demo') === '1') demo();
