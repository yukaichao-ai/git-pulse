/**
 * Repository-local word clustering. It uses only the names and already loaded
 * commit subjects supplied by the caller. No network, storage or model service.
 * A cluster describes shared vocabulary, not task ownership or completion.
 */
const PALETTE = ['#60a5fa', '#a78bfa', '#22d3b6', '#f6be64', '#f472b6', '#38bdf8', '#fb9273', '#a3cf72', '#c4a5fd', '#7dd3c7'];
const DEFAULT_STOP_WORDS = new Set(`a an and are as at be been being by can for from has have in into is it its of on or our the their these this to was were will with without
  add added adds adjust change changes changed chore commit commits create created current develop development dot agent agents assistant automation bot branch branches codex feature feat fix fixed fixes hotfix improve improvement issue issues local merge merged merges model models new origin patch pull ref refs release remote request requests task tasks temp test tests trial trials update updated updates use using version work workflow wip
  readme based only todo utc
  的 了 和 与 及 或 在 为 对 将 把 从 到 是 有 无 本次 当前 新增 更新 修改 修复 调整 优化 添加 完成 提交 分支 合并 工作 实验 试验 测试 仅 以及 进行 已经 仍然 相关 需要 一个 通过 使用`.split(/\s+/).filter(Boolean));
const MAX_DOCUMENTS = 1000;
const MAX_NAME_CHARS = 512;
const MAX_SUBJECT_CHARS = 700;
const SAMPLE_DEPTH = 3;
let chineseSegmenter;
try {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) chineseSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
} catch { /* The deterministic character-bigram fallback remains available. */ }

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const han = /\p{Script=Han}/u;

// This is a display identifier, not a cryptographic digest or a credential.
function displayHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

function plainTokens(text) {
  if (typeof text !== 'string') return [];
  const source = text.slice(0, 4096).normalize('NFKC')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/([a-z0-9])([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const result = [];
  for (const part of source.match(/[a-z][a-z0-9]*|\p{Script=Han}+/gu) || []) {
    if (han.test(part)) {
      if (chineseSegmenter) {
        for (const item of chineseSegmenter.segment(part)) {
          if (item.isWordLike && item.segment.length >= 2) result.push(item.segment);
        }
      } else if (part.length <= 4) result.push(part);
      else for (let i = 0; i + 1 < part.length; i++) result.push(part.slice(i, i + 2));
      continue;
    }
    if (part.length < 2 || part.length > 48 || /^[a-f0-9]{7,64}$/.test(part)) continue;
    // Short single-letter iteration numbers and explicit workflow counters are
    // metadata. Technical identifiers such as rk3576, csi0 and typec survive.
    if (/^(?:[a-z]|trial|task|branch|agent|model|run|build|rev|version)\d+$/.test(part)) continue;
    let token = part;
    if (/^[a-z]{4,}ies$/.test(token)) token = token.slice(0, -3) + 'y';
    else if (/^[a-z]{5,}s$/.test(token) && !/(?:ss|us|is)$/.test(token)) token = token.slice(0, -1);
    result.push(token);
  }
  return result;
}

function stopSet(additional) {
  const stop = new Set(DEFAULT_STOP_WORDS);
  // Apply the same light normalization to default inflected forms.
  for (const word of DEFAULT_STOP_WORDS) for (const token of plainTokens(word)) stop.add(token);
  if (Array.isArray(additional)) {
    for (const item of additional.slice(0, 200)) {
      for (const token of plainTokens(typeof item === 'string' ? item.slice(0, 100) : '')) stop.add(token);
    }
  }
  return stop;
}

/** Normalized lexical terms; callers must still render labels as plain text. */
export function tokenizeWords(text, { stopWords = [] } = {}) {
  const stop = stopSet(stopWords);
  return plainTokens(text).filter(word => !stop.has(word));
}

function ancestors(head, nodes) {
  const seen = new Set();
  const stack = head ? [head] : [];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    const node = nodes.get(id);
    if (!node) continue;
    seen.add(id);
    if (Array.isArray(node.parents)) for (const parent of node.parents) if (typeof parent === 'string') stack.push(parent);
  }
  return seen;
}

function sampleSubjects(sha, nodes, mainHistory, heads) {
  const samples = [];
  const seen = new Set();
  let id = sha;
  for (let depth = 0; depth < SAMPLE_DEPTH; depth++) {
    if (seen.has(id)) break;
    seen.add(id);
    const node = nodes.get(id);
    if (!node) break;
    const parents = Array.isArray(node.parents) ? node.parents.filter(p => typeof p === 'string') : [];
    const subject = typeof node.message === 'string' ? node.message.split('\n', 1)[0].slice(0, MAX_SUBJECT_CHARS) : '';
    // Merge subjects usually describe other branches, not this branch's topic.
    if (parents.length < 2 && !/^\s*(?:merge\b|合并)/i.test(subject)) samples.push({ id, subject, depth });
    if (parents.length !== 1) break;
    const parent = parents[0];
    if (mainHistory.has(parent) || heads.has(parent)) break;
    id = parent;
  }
  return samples;
}

function suppressSharedNamespace(documents) {
  const occurrences = new Map();
  for (const doc of documents) for (const word of doc.nameWeights.keys()) {
    if (!occurrences.has(word)) occurrences.set(word, []);
    occurrences.get(word).push(doc);
  }
  // A repository-wide prefix cannot distinguish recurring subtopics. Keep
  // common words when there is no recurring alternative: they may describe
  // the repository's sole direction, rather than a redundant namespace.
  if (![...occurrences.values()].some(members => members.length > 1 && members.length < documents.length)) return;
  const universal = new Set([...occurrences].filter(([, members]) => members.length === documents.length).map(([word]) => word));
  const shared = new Set(universal);
  // A recurring leading modifier can span established topics (for example,
  // a preview iteration of several modules). Its co-occurring topic must be
  // more widely supported in every member, and must vary across members.
  for (const [word, members] of occurrences) {
    if (universal.has(word) || members.length < 2) continue;
    const topics = new Set();
    const modifier = members.every(doc => {
      const words = [...doc.nameWeights.keys()].filter(term => !universal.has(term));
      if (words[0] !== word) return false;
      const topic = words.find(term => occurrences.get(term).length > members.length);
      if (!topic) return false;
      topics.add(topic);
      return true;
    });
    if (modifier && topics.size > 1) shared.add(word);
  }
  for (const doc of documents) {
    for (const word of shared) { doc.nameWeights.delete(word); doc.subjectWeights.delete(word); }
    const first = doc.nameWeights.keys().next().value;
    if (first) doc.nameWeights.set(first, 1.6);
  }
}

function normalizedVector(weights, idf, exponent = 1) {
  const vector = new Map();
  let squared = 0;
  for (const [word, weight] of weights) {
    const value = weight * (idf.get(word) || 1) ** exponent;
    if (!Number.isFinite(value) || value <= 0) continue;
    vector.set(word, value);
    squared += value * value;
  }
  const norm = Math.sqrt(squared);
  if (norm) for (const [word, value] of vector) vector.set(word, value / norm);
  return vector;
}

function cosine(left, right) {
  if (left.size > right.size) [left, right] = [right, left];
  let value = 0;
  for (const [word, weight] of left) value += weight * (right.get(word) || 0);
  return Math.min(1, Math.max(0, value));
}

function affinity(left, right) {
  const names = cosine(left.nameVector, right.nameVector);
  const subjects = cosine(left.subjectVector, right.subjectVector);
  if (!left.nameVector.size || !right.nameVector.size) return subjects * .84;
  // Distinctive branch words dominate. Strong subject overlap can still group
  // names with different wording; common ancestors have already been excluded.
  return Math.max(.78 * names + .22 * subjects, .55 * subjects);
}

function clusterDocuments(documents) {
  const count = documents.length;
  const matrix = Array.from({ length: count }, () => new Float32Array(count));
  const candidates = [];
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const score = affinity(documents[i], documents[j]);
      matrix[i][j] = matrix[j][i] = score;
      if (score >= .34) candidates.push({ i, j, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const roots = Array.from({ length: count }, (_, i) => i);
  const members = new Map(roots.map(i => [i, [i]]));
  const find = i => {
    while (roots[i] !== i) { roots[i] = roots[roots[i]]; i = roots[i]; }
    return i;
  };
  for (const edge of candidates) {
    const a = find(edge.i), b = find(edge.j);
    if (a === b) continue;
    const left = members.get(a), right = members.get(b);
    let sum = 0, supported = 0;
    for (const i of left) for (const j of right) {
      sum += matrix[i][j];
      if (matrix[i][j] >= .25) supported++;
    }
    const pairs = left.length * right.length;
    // Average linkage prevents a single shared-word bridge from chaining two
    // otherwise unrelated directions into one giant connected component.
    if (sum / pairs < .34 || supported / pairs < .6) continue;
    const winner = Math.min(a, b), loser = Math.max(a, b);
    roots[loser] = winner;
    members.set(winner, [...left, ...right].sort((i, j) => i - j));
    members.delete(loser);
  }
  return [...members.values()].map(indices => indices.map(i => documents[i]));
}

function wordsForCluster(members, globalFrequency) {
  const nameFrequency = new Map(), subjectFrequency = new Map();
  for (const member of members) {
    for (const word of member.nameWeights.keys()) nameFrequency.set(word, (nameFrequency.get(word) || 0) + 1);
    for (const word of member.subjectWeights.keys()) subjectFrequency.set(word, (subjectFrequency.get(word) || 0) + 1);
  }
  const scores = new Map();
  for (const word of new Set([...nameFrequency.keys(), ...subjectFrequency.keys()])) {
    const names = nameFrequency.get(word) || 0, subjects = subjectFrequency.get(word) || 0;
    const support = Math.max(names, subjects);
    const purity = support / Math.max(1, globalFrequency.get(word) || 0);
    scores.set(word, (names * 3 + subjects * .35) * (.7 + purity));
  }
  const ranked = [...scores].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
  const keywords = ranked.slice(0, 5).map(([word]) => word);
  const labelTerms = ranked.filter(([word, score]) => score >= (ranked[0]?.[1] || 0) * .72 &&
    Math.max(nameFrequency.get(word) || 0, subjectFrequency.get(word) || 0) >= Math.ceil(members.length * .6)).slice(0, 2).map(([word]) => word);
  if (!labelTerms.length && keywords.length) labelTerms.push(keywords[0]);
  const display = word => /^[a-z]{2,4}$/.test(word) ? word.toUpperCase() : word;
  return { keywords, label: labelTerms.map(display).join(' · ') || '待归类' };
}

function retainIdentities(groups, previous) {
  const old = Array.isArray(previous?.groups) ? previous.groups.filter(group => group.id !== 'main' && group.id !== 'other') : [];
  const matches = [];
  for (let i = 0; i < groups.length; i++) {
    const names = new Set(groups[i].branches.map(branch => branch.name));
    for (let j = 0; j < old.length; j++) {
      if (!Array.isArray(old[j].branches)) continue;
      const intersection = old[j].branches.reduce((sum, branch) => sum + Number(names.has(branch.name)), 0);
      const vocabulary = (old[j].keywords || []).filter(word => groups[i].keywords.includes(word)).length;
      const union = names.size + old[j].branches.length - intersection;
      const overlap = intersection / Math.max(1, union);
      if (intersection && (overlap >= .25 || vocabulary)) matches.push({ i, j, score: overlap * 3 + intersection / Math.max(1, old[j].branches.length) + vocabulary * .05 });
    }
  }
  matches.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const usedNew = new Set(), usedOld = new Set(), ids = new Set(['main', 'other']);
  for (const { i, j } of matches) {
    if (usedNew.has(i) || usedOld.has(j) || typeof old[j].id !== 'string' || ids.has(old[j].id)) continue;
    groups[i].id = old[j].id;
    groups[i].color = /^#[0-9a-f]{6}$/i.test(old[j].color || '') ? old[j].color : PALETTE[j % PALETTE.length];
    // Keep a readable name stable only while its representative vocabulary is
    // still present. Configuration changes can deliberately remove a term.
    const priorTerms = plainTokens(old[j].label || '');
    if (priorTerms.length && priorTerms.every(word => groups[i].keywords.includes(word))) groups[i].label = old[j].label;
    usedNew.add(i); usedOld.add(j); ids.add(groups[i].id);
  }
  for (let i = 0; i < groups.length; i++) {
    if (usedNew.has(i)) continue;
    const stem = 'words-' + displayHash(groups[i].keywords.slice(0, 3).join('|') || groups[i].branches[0]?.name || String(i));
    let id = stem, suffix = 1;
    while (ids.has(id)) id = stem + '-' + suffix++;
    groups[i].id = id;
    ids.add(id);
    const paletteStart = parseInt(displayHash(id), 36) % PALETTE.length;
    let choice = PALETTE[paletteStart];
    for (let offset = 0; offset < PALETTE.length; offset++) {
      const candidate = PALETTE[(paletteStart + offset) % PALETTE.length];
      if (!groups.some(group => group !== groups[i] && group.color === candidate)) { choice = candidate; break; }
    }
    groups[i].color = choice;
  }
  const oldOrder = new Map(old.map((group, index) => [group.id, index]));
  groups.sort((a, b) => (oldOrder.get(a.id) ?? Infinity) - (oldOrder.get(b.id) ?? Infinity) || b.branches.length - a.branches.length || compareText(a.label, b.label) || compareText(a.id, b.id));
}

/**
 * @returns {{groups: Array, byBranch: Map<string,string>, method: string,
 *   signature: string, stats: Object}}
 * Pass the previous return value to retain IDs, labels and colors on refresh.
 * maxGroups limits inferred vocabulary groups; main and other are additional.
 */
export function clusterBranches({ refs = new Map(), nodes = new Map(), main = 'main', previous = null, maxGroups = 10, stopWords = [] } = {}) {
  nodes = nodes instanceof Map ? nodes : new Map();
  const branches = (refs instanceof Map ? [...refs] : []).filter(([name, sha]) => typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME_CHARS && typeof sha === 'string' && sha.length > 0 && sha.length <= 128)
    .map(([name, sha]) => ({ name, sha })).sort((a, b) => compareText(a.name, b.name));
  const limit = Number.isFinite(Number(maxGroups)) ? Math.min(20, Math.max(1, Math.round(Number(maxGroups)))) : 10;
  const stop = stopSet(stopWords);
  const tokenize = value => plainTokens(value).filter(word => !stop.has(word));
  const mainBranch = branches.find(branch => branch.name === main);
  const mainHistory = ancestors(mainBranch?.sha, nodes);
  const heads = new Set(branches.map(branch => branch.sha));
  const eligible = branches.filter(branch => branch.name !== main);
  const sampled = eligible.slice(0, MAX_DOCUMENTS).map(branch => ({ ...branch, samples: sampleSubjects(branch.sha, nodes, mainHistory, heads) }));
  const sampleUse = new Map();
  for (const doc of sampled) for (const sample of doc.samples) sampleUse.set(sample.id, (sampleUse.get(sample.id) || 0) + 1);
  const documents = sampled.map(doc => {
    const nameWords = [...new Set(tokenize(doc.name))].slice(0, 24);
    const nameWeights = new Map(nameWords.map((word, i) => [word, i === 0 ? 1.6 : 1]));
    const subjectWeights = new Map();
    for (const sample of doc.samples) {
      // Repeated subjects reached through shared history (or shared head SHAs)
      // are repository evidence, not evidence that these branch topics match.
      // Omitting them matters: merely scaling each whole vector would cancel
      // during cosine normalization and still create false similarity.
      if ((sampleUse.get(sample.id) || 0) > 1) continue;
      const words = [...new Set(tokenize(sample.subject))].slice(0, 40);
      const weight = 1 / (1 + sample.depth);
      for (const word of words) subjectWeights.set(word, Math.min(2, (subjectWeights.get(word) || 0) + weight));
    }
    return { ...doc, nameWeights, subjectWeights };
  });
  suppressSharedNamespace(documents);
  const signature = displayHash(JSON.stringify([main, limit, [...stop].sort(compareText), branches, documents.map(doc => [doc.name, [...doc.nameWeights], [...doc.subjectWeights]])]));
  if (previous?.signature === signature && previous.byBranch instanceof Map && Array.isArray(previous.groups)) return previous;
  const frequency = new Map();
  for (const doc of documents) for (const word of new Set([...doc.nameWeights.keys(), ...doc.subjectWeights.keys()])) frequency.set(word, (frequency.get(word) || 0) + 1);
  const idf = new Map([...frequency].map(([word, count]) => [word, 1 + Math.log((1 + documents.length) / (1 + count))]));
  for (const doc of documents) {
    doc.nameVector = normalizedVector(doc.nameWeights, idf, .25);
    doc.subjectVector = normalizedVector(doc.subjectWeights, idf);
  }
  const informative = documents.filter(doc => doc.nameVector.size || doc.subjectVector.size);
  const other = documents.filter(doc => !doc.nameVector.size && !doc.subjectVector.size).map(({ name, sha }) => ({ name, sha }));
  other.push(...eligible.slice(MAX_DOCUMENTS));
  let inferred = [];
  for (const members of clusterDocuments(informative)) {
    // A lone generic branch with only a commit subject provides too little
    // evidence for a stable named direction. Keep it explicitly unclassified.
    if (members.length === 1 && !members[0].nameWeights.size) {
      other.push({ name: members[0].name, sha: members[0].sha });
      continue;
    }
    const words = wordsForCluster(members, frequency);
    inferred.push({ ...words, branches: members.map(({ name, sha }) => ({ name, sha })) });
  }
  inferred.sort((a, b) => b.branches.length - a.branches.length || compareText(a.label, b.label));
  for (const group of inferred.slice(limit)) other.push(...group.branches);
  inferred = inferred.slice(0, limit);
  retainIdentities(inferred, previous);
  const groups = [];
  if (mainBranch) groups.push({ id: 'main', label: '主线', color: '#64e1ce', keywords: [], branches: [mainBranch] });
  groups.push(...inferred);
  if (other.length) groups.push({ id: 'other', label: '待归类', color: '#94a3b8', keywords: [], branches: other.sort((a, b) => compareText(a.name, b.name)) });
  const byBranch = new Map();
  for (const group of groups) for (const branch of group.branches) byBranch.set(branch.name, group.id);
  return {
    groups, byBranch, method: '词语聚类 · TF-IDF', signature,
    stats: { totalBranches: branches.length, documents: documents.length, inferredGroups: inferred.length, unclassified: other.length, limited: eligible.length > MAX_DOCUMENTS },
  };
}
