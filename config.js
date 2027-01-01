import { validRepo } from './core.js';

export const CONFIG_APP = 'git-pulse';
export const CONFIG_VERSION = 1;
export const MAX_CONFIG_BYTES = 128 * 1024;
export const VIEW_PREFERENCES_KEY = 'git-pulse-display-preferences-v1';
export const MANUAL_INACTIVE_MINUTES = Object.freeze([1, 5, 15, 30, 60, 180, 360, 720, 1440, 4320, 10080, 20160, 43200]);
export const DEFAULT_MANUAL_INACTIVE_MINUTES = 10080;
const encoder = new TextEncoder();
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export class ConfigError extends Error {
  constructor(message = '配置格式无效', code = 'INVALID_CONFIG') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

function fail(message, code) { throw new ConfigError(message, code); }

// Inspect descriptors before reading values: JSON has no accessors, symbols or
// exotic prototypes, and accepting them from in-memory callers is unnecessary.
function record(value, allowed, message = '配置格式无效') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(message);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(message);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) fail('配置包含不支持的字段', 'UNKNOWN_FIELD');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !own(descriptor, 'value')) fail(message);
  }
  return value;
}

function numeric(value, minimum, maximum, message, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) fail(message);
  return value;
}

export function defaultSettings() {
  return {
    view: '3d', interval: 15,
    clustering: { maxGroups: 10, stopWords: [] },
    flow: { compressed: true, focusActive: true, autoHideInactive: true, inactivityMode: 'auto', manualInactiveMinutes: DEFAULT_MANUAL_INACTIVE_MINUTES, branchRules: [], yaw: -18, pitch: 34, zoom: 100 },
  };
}

export function validateSettings(input = {}) {
  record(input, ['view', 'interval', 'clustering', 'flow'], '展示设置格式无效');
  const defaults = defaultSettings();
  const view = own(input, 'view') ? input.view : defaults.view;
  if (!['3d', '2d', 'history'].includes(view)) fail('展示视图无效');
  const interval = own(input, 'interval') ? input.interval : defaults.interval;
  if (![15, 30, 60].includes(interval)) fail('同步间隔必须为 15、30 或 60 秒');
  const clustering = own(input, 'clustering') ? record(input.clustering, ['maxGroups', 'stopWords'], '聚类设置格式无效') : {};
  const maxGroups = own(clustering, 'maxGroups') ? numeric(clustering.maxGroups, 1, 20, '词语分组数量应为 1 至 20 的整数', true) : defaults.clustering.maxGroups;
  const terms = own(clustering, 'stopWords') ? clustering.stopWords : [];
  if (!Array.isArray(terms) || terms.length > 200) fail('停用词列表无效');
  const stopWords = [];
  const seen = new Set();
  for (const term of terms) {
    if (typeof term !== 'string' || term.length > 80 || /[\u0000-\u001f\u007f]/u.test(term)) fail('停用词列表无效');
    const word = term.trim().normalize('NFKC');
    if (!word || word.length > 80) fail('停用词列表无效');
    if (!seen.has(word)) { seen.add(word); stopWords.push(word); }
  }
  const flow = own(input, 'flow') ? record(input.flow, ['compressed', 'focusActive', 'autoHideInactive', 'inactiveDays', 'inactivityMode', 'manualInactiveMinutes', 'branchRules', 'yaw', 'pitch', 'zoom'], '汇合图设置格式无效') : {};
  const compressed = own(flow, 'compressed') ? flow.compressed : defaults.flow.compressed;
  if (typeof compressed !== 'boolean') fail('自动压缩设置无效');
  const focusActive = own(flow, 'focusActive') ? flow.focusActive : defaults.flow.focusActive;
  if (typeof focusActive !== 'boolean') fail('当前开发聚焦设置无效');
  let autoHideInactive = own(flow, 'autoHideInactive') ? flow.autoHideInactive : defaults.flow.autoHideInactive;
  if (typeof autoHideInactive !== 'boolean') fail('闲置分支收起开关无效');
  const legacy = own(flow, 'inactiveDays');
  if (legacy && ![0, 1, 3, 7, 14, 30].includes(flow.inactiveDays)) fail('闲置分支收起时间无效');
  // Inspect the supplied fields before applying defaults. A previously chosen
  // day value is a manual choice, including zero's disabled-hiding semantics.
  const inactivityMode = own(flow, 'inactivityMode') ? flow.inactivityMode
    : legacy || own(flow, 'manualInactiveMinutes') ? 'manual' : defaults.flow.inactivityMode;
  if (!['auto', 'manual'].includes(inactivityMode)) fail('闲置期限模式无效');
  const migratedMinutes = legacy && flow.inactiveDays > 0 ? flow.inactiveDays * 1440 : defaults.flow.manualInactiveMinutes;
  const manualInactiveMinutes = own(flow, 'manualInactiveMinutes') ? flow.manualInactiveMinutes : migratedMinutes;
  if (!MANUAL_INACTIVE_MINUTES.includes(manualInactiveMinutes)) fail('手动闲置期限无效');
  if (legacy && (inactivityMode !== 'manual' || flow.inactiveDays > 0 && manualInactiveMinutes !== migratedMinutes)) fail('新旧闲置期限设置冲突');
  if (legacy && flow.inactiveDays === 0) autoHideInactive = false;
  const rules = own(flow, 'branchRules') ? flow.branchRules : [];
  if (!Array.isArray(rules) || rules.length > 500) fail('分支关注规则无效');
  const branchRules = [], branchNames = new Set();
  for (const rule of rules) {
    record(rule, ['name', 'mode', 'sha'], '分支关注规则无效');
    if (typeof rule.name !== 'string' || !rule.name || rule.name.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(rule.name) || branchNames.has(rule.name)) fail('分支关注规则无效');
    branchNames.add(rule.name);
    if (rule.mode === 'pin') {
      if (own(rule, 'sha')) fail('固定关注规则无效');
      branchRules.push({ name: rule.name, mode: 'pin' });
    } else if (rule.mode === 'snooze') {
      if (typeof rule.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(rule.sha)) fail('暂不关注规则无效');
      branchRules.push({ name: rule.name, mode: 'snooze', sha: rule.sha.toLowerCase() });
    } else fail('分支关注方式无效');
  }
  return {
    view, interval, clustering: { maxGroups, stopWords },
    flow: {
      compressed,
      focusActive,
      autoHideInactive,
      inactivityMode,
      manualInactiveMinutes,
      branchRules,
      yaw: own(flow, 'yaw') ? numeric(flow.yaw, -65, 65, '旋转角度超出范围') : defaults.flow.yaw,
      pitch: own(flow, 'pitch') ? numeric(flow.pitch, 12, 65, '俯仰角度超出范围') : defaults.flow.pitch,
      zoom: own(flow, 'zoom') ? numeric(flow.zoom, 70, 160, '缩放比例超出范围') : defaults.flow.zoom,
    },
  };
}

/** Only non-repository display preferences may be reused in an anonymous view. */
export function validateDisplayPreferences(input) {
  const keys = ['compressed', 'focusActive', 'autoHideInactive', 'inactivityMode', 'manualInactiveMinutes'];
  record(input, ['version', 'inactiveDays', ...keys], '显示偏好格式无效');
  if (input.version !== 1) fail('显示偏好版本无效');
  const flow = {};
  for (const key of keys) if (own(input, key)) flow[key] = input[key];
  if (own(input, 'inactiveDays')) flow.inactiveDays = input.inactiveDays;
  const normalized = validateSettings({ flow }).flow;
  return { version: 1, ...Object.fromEntries(keys.map(key => [key, normalized[key]])) };
}

function base64Size(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) fail('加密凭据格式无效', 'INVALID_VAULT');
  let binary;
  try { binary = atob(value); }
  catch { fail('加密凭据格式无效', 'INVALID_VAULT'); }
  if (btoa(binary) !== value) fail('加密凭据格式无效', 'INVALID_VAULT');
  return binary.length;
}

function validateVault(blob) {
  if (typeof blob !== 'string' || blob.length > 40000) fail('加密凭据格式无效', 'INVALID_VAULT');
  let parsed;
  try { parsed = JSON.parse(blob); }
  catch { fail('加密凭据格式无效', 'INVALID_VAULT'); }
  try {
    record(parsed, ['v', 'salt', 'iv', 'cipher'], '加密凭据格式无效');
    if (parsed.v !== 1 || base64Size(parsed.salt) !== 16 || base64Size(parsed.iv) !== 12) fail('加密凭据格式无效', 'INVALID_VAULT');
    const size = base64Size(parsed.cipher);
    if (size < 16 || size > 20000) fail('加密凭据格式无效', 'INVALID_VAULT');
  } catch { fail('加密凭据格式无效', 'INVALID_VAULT'); }
  // Preserve the exact existing core.js vault. This module never decrypts it,
  // compares its encrypted repo anchor, or introduces another cipher format.
  return blob;
}

export function validateAuth(input = { mode: 'none' }) {
  record(input, ['mode', 'vault', 'token'], '凭据配置格式无效');
  if (input.mode === 'none') {
    if (own(input, 'token') || own(input, 'vault')) fail('匿名配置不能包含凭据');
    return { mode: 'none' };
  }
  if (input.mode === 'password') {
    if (own(input, 'token') || !own(input, 'vault')) fail('密码保护的配置应只包含加密凭据');
    return { mode: 'password', vault: validateVault(input.vault) };
  }
  if (input.mode === 'plain') {
    if (own(input, 'vault') || typeof input.token !== 'string') fail('Token 配置格式无效');
    const token = input.token.trim();
    if (!token || token.length > 8192 || !/^[\x21-\x7e]+$/.test(token)) fail('Token 配置格式无效');
    return { mode: 'plain', token };
  }
  fail('凭据保护方式无效');
}

export function validateConfig(input) {
  record(input, ['app', 'version', 'repo', 'view', 'interval', 'clustering', 'flow', 'auth']);
  if (input.app !== CONFIG_APP || input.version !== CONFIG_VERSION) fail('不支持的 Git Pulse 配置版本', 'UNSUPPORTED_VERSION');
  if (typeof input.repo !== 'string' || input.repo.length > 220) fail('仓库应为 owner/repository', 'INVALID_REPOSITORY');
  const repo = validRepo(input.repo);
  if (!repo) fail('仓库应为 owner/repository', 'INVALID_REPOSITORY');
  const supplied = {};
  for (const key of ['view', 'interval', 'clustering', 'flow']) if (own(input, key)) supplied[key] = input[key];
  const settings = validateSettings(supplied);
  const auth = validateAuth(own(input, 'auth') ? input.auth : { mode: 'none' });
  return { app: CONFIG_APP, version: CONFIG_VERSION, repo: decodeURIComponent(repo), ...settings, auth };
}

export function serializeConfig(value) {
  const text = JSON.stringify(validateConfig(value), null, 2);
  if (encoder.encode(text).length > MAX_CONFIG_BYTES) fail('配置内容过长', 'CONFIG_TOO_LARGE');
  return text;
}

export function parseConfig(text) {
  if (typeof text !== 'string') fail('请粘贴配置文本');
  if (text.length > MAX_CONFIG_BYTES || encoder.encode(text).length > MAX_CONFIG_BYTES) fail('配置内容过长', 'CONFIG_TOO_LARGE');
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { fail('配置不是有效的 JSON 文本', 'INVALID_JSON'); }
  return validateConfig(parsed);
}
