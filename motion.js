/* Visual polish only. No credentials, repository requests, or invented graph edges. */
const byId = id => document.getElementById(id);
const body = document.body;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const preferenceKey = 'git-pulse-motion-v1';
let preferred = true;
try { preferred = localStorage.getItem(preferenceKey) !== 'off'; } catch { /* Private browsing is supported. */ }
let toastTimer;
let graphFrame;
let previousMode = '';
const seenRows = new Set();

function toast(message) {
  const target = byId('motionToast');
  if (!target) return;
  clearTimeout(toastTimer);
  target.textContent = message;
  target.classList.add('visible');
  toastTimer = setTimeout(() => target.classList.remove('visible'), 2300);
}

function motionEnabled() { return preferred && !reducedMotion.matches; }
function applyMotionPreference() {
  const enabled = motionEnabled();
  body.classList.toggle('motion-off', !enabled);
  const toggle = byId('motionToggle');
  if (toggle) {
    toggle.setAttribute('aria-pressed', String(enabled));
    const label = reducedMotion.matches ? '系统已启用减少动态效果' : enabled ? '关闭动效' : '开启动效';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }
}
byId('motionToggle')?.addEventListener('click', () => {
  if (reducedMotion.matches) {
    toast('已遵循系统的“减少动态效果”设置');
    return;
  }
  preferred = !preferred;
  try { localStorage.setItem(preferenceKey, preferred ? 'on' : 'off'); } catch { /* Preference remains in memory. */ }
  applyMotionPreference();
  toast(preferred ? '动效已开启' : '已切换为静态显示');
});
reducedMotion.addEventListener('change', applyMotionPreference);
function pageVisibility() { body.classList.toggle('page-hidden', document.hidden); }
document.addEventListener('visibilitychange', pageVisibility);
applyMotionPreference();
pageVisibility();

function decorateGraph() {
  graphFrame = null;
  const graph = byId('graph');
  const mode = body.dataset.mode || 'disconnected';
  if (mode !== previousMode) { seenRows.clear(); previousMode = mode; }
  const label = byId('graphModeLabel');
  if (label) label.textContent = body.dataset.paused === 'true' ? 'MONITORING PAUSED' : mode === 'demo' ? 'SYNTHETIC DEMO / 模拟数据' : mode === 'live' ? 'GITHUB / READ ONLY' : 'READY TO CONNECT';
  if (!graph) return;
  const paths = [...graph.querySelectorAll('.graphsvg path:not(.flow-trace)')].filter(p => !p.hasAttribute('stroke-dasharray'));
  const surface = graph.querySelector('.graphsvg');
  if (surface) {
    const signature = `${paths.length}:` + paths.slice(0, 24).map(p => p.getAttribute('data-edge') || p.getAttribute('d')).join('|');
    if (surface.dataset.motionSignature !== signature) {
      surface.dataset.motionSignature = signature;
      surface.querySelectorAll('.flow-trace,.pulse-ring').forEach(el => el.remove());
      // These highlights clone only edges already rendered by the real DAG layout.
      paths.slice(0, 24).filter((_, i) => i % 2 === 0).forEach((path, i) => {
        const trace = path.cloneNode(false);
        trace.removeAttribute('id');
        trace.removeAttribute('data-edge');
        trace.setAttribute('class', 'flow-trace');
        trace.setAttribute('aria-hidden', 'true');
        trace.setAttribute('pathLength', '100');
        trace.setAttribute('stroke-width', '1.8');
        trace.setAttribute('fill', 'none');
        trace.removeAttribute('opacity');
        trace.style.setProperty('--flow-duration', `${6 + (i % 4) * 1.2}s`);
        trace.style.setProperty('--flow-delay', `${-(i * 1.3)}s`);
        surface.append(trace);
      });
      [...surface.querySelectorAll('circle.node-halo,circle[r="8"]')].slice(0, 6).forEach((node, i) => {
        const ring = node.cloneNode(false);
        ring.removeAttribute('id');
        ring.removeAttribute('data-sha');
        ring.setAttribute('class', 'pulse-ring');
        ring.setAttribute('aria-hidden', 'true');
        ring.setAttribute('fill', 'none');
        ring.setAttribute('stroke', node.getAttribute('fill') || '#a18af5');
        ring.setAttribute('stroke-width', '.8');
        ring.setAttribute('r', '7');
        ring.removeAttribute('opacity');
        ring.style.setProperty('--pulse-delay', `${-i * .6}s`);
        surface.append(ring);
      });
    }
  }
  let entrance = 0;
  graph.querySelectorAll('.commitrow').forEach(row => {
    const id = row.dataset.sha || row.querySelector('.sha')?.textContent;
    if (!id) return;
    if (!seenRows.has(id) && entrance < 14 && motionEnabled()) {
      row.classList.add('row-enter');
      row.style.setProperty('--enter-delay', `${entrance++ * 24}ms`);
      row.addEventListener('animationend', () => row.classList.remove('row-enter'), { once: true });
    }
    seenRows.add(id);
  });
  // Bounded visual-only memory; repository history remains owned by app.js.
  if (seenRows.size > 5000) {
    seenRows.clear();
    graph.querySelectorAll('.commitrow').forEach(row => seenRows.add(row.dataset.sha || row.querySelector('.sha')?.textContent));
  }
}
function scheduleGraph() {
  if (graphFrame) return;
  graphFrame = requestAnimationFrame(decorateGraph);
}
document.addEventListener('gitpulse:render', scheduleGraph);
if (byId('graph')) new MutationObserver(scheduleGraph).observe(byId('graph'), { childList: true });
new MutationObserver(scheduleGraph).observe(body, { attributes: true, attributeFilter: ['data-mode', 'data-paused'] });

for (const id of ['branches', 'commits', 'merges', 'recent', 'changes']) {
  const element = byId(id);
  if (!element) continue;
  let previousValue = element.textContent;
  let resetTimer;
  new MutationObserver(() => {
    const nextValue = element.textContent;
    if (previousValue === nextValue) return;
    previousValue = nextValue;
    if (!motionEnabled()) return;
    clearTimeout(resetTimer);
    element.classList.remove('value-updated');
    void element.offsetWidth;
    element.classList.add('value-updated');
    resetTimer = setTimeout(() => element.classList.remove('value-updated'), 500);
  }).observe(element, { childList: true, characterData: true, subtree: true });
}

const detail = byId('detail');
if (detail) {
  let selectedText = '';
  let detailTimer;
  new MutationObserver(() => {
    const next = detail.querySelector('h3')?.textContent || '';
    if (next === selectedText) return;
    selectedText = next;
    if (!motionEnabled() || !next) return;
    clearTimeout(detailTimer);
    detail.classList.remove('detail-arrived');
    void detail.offsetWidth;
    detail.classList.add('detail-arrived');
    detailTimer = setTimeout(() => detail.classList.remove('detail-arrived'), 380);
  }).observe(detail, { childList: true, subtree: true });
}

const graphPanel = document.querySelector('.graphpanel');
const fullScreenButton = byId('fullscreen');
function updateFullscreenLabel() {
  const expanded = document.fullscreenElement === graphPanel || graphPanel?.classList.contains('is-expanded');
  const label = expanded ? '退出全屏图谱' : '全屏查看提交图谱';
  fullScreenButton?.setAttribute('aria-label', label);
  fullScreenButton?.setAttribute('aria-pressed', String(!!expanded));
  if (fullScreenButton) fullScreenButton.title = label;
}
fullScreenButton?.addEventListener('click', async () => {
  if (!graphPanel) return;
  try {
    if (document.fullscreenElement === graphPanel) await document.exitFullscreen();
    else if (graphPanel.classList.contains('is-expanded')) graphPanel.classList.remove('is-expanded');
    else if (graphPanel.requestFullscreen) await graphPanel.requestFullscreen();
    else graphPanel.classList.add('is-expanded');
  } catch {
    // Fullscreen can be disallowed by an embedding host. Keep the same useful layout.
    graphPanel.classList.toggle('is-expanded');
  }
  updateFullscreenLabel();
});
document.addEventListener('fullscreenchange', updateFullscreenLabel);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && graphPanel?.classList.contains('is-expanded')) {
    graphPanel.classList.remove('is-expanded');
    updateFullscreenLabel();
  }
  const typing = event.target instanceof Element && (event.target.matches('input,textarea,select') || event.target.closest('[contenteditable="true"]'));
  if (event.key === '/' && !typing && !byId('authDialog')?.open && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    byId('branchSearch')?.focus();
  }
});
scheduleGraph();
