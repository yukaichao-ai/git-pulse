import { validateAuth, validateConfig, validateSettings } from './config.js';

export const PROFILE_STORE_KEY = 'git-pulse-profiles-v1';
export const CREDENTIAL_STORE_KEY = 'git-pulse-credentials-v1';
const MAX_RECORDS = 100;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const encoder = new TextEncoder();
let fallbackCounter = 0;

export class ProfileStoreError extends Error {
  constructor(message, code = 'INVALID_PROFILE') {
    super(message);
    this.name = 'ProfileStoreError';
    this.code = code;
  }
}

function fail(message, code) { throw new ProfileStoreError(message, code); }

function record(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('本地连接资料格式无效');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail('本地连接资料格式无效');
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) fail('本地连接资料包含不支持的字段');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !own(descriptor, 'value')) fail('本地连接资料格式无效');
  }
  return value;
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value)) fail('本地连接标识无效');
  return value;
}

function label(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > 120 || /[\u0000-\u001f\u007f]/u.test(value)) fail('连接名称无效');
  return value.trim() || fallback;
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) fail('本地连接时间格式无效');
  return value;
}

function nextId(prefix, records) {
  let id;
  do {
    id = typeof globalThis.crypto?.randomUUID === 'function'
      ? prefix + '-' + globalThis.crypto.randomUUID()
      : prefix + '-' + Date.now().toString(36) + '-' + (++fallbackCounter).toString(36);
  } while (records.some(item => item.id === id));
  return id;
}

function checkedCredential(value) {
  record(value, ['id', 'label', 'auth', 'createdAt', 'updatedAt']);
  const auth = validateAuth(value.auth);
  if (auth.mode === 'none') fail('共享凭据需要提供 Token');
  return {
    id: identifier(value.id), label: label(value.label, 'GitHub Token'), auth,
    createdAt: timestamp(value.createdAt), updatedAt: timestamp(value.updatedAt),
  };
}

function checkedProfile(value) {
  record(value, ['id', 'label', 'repo', 'settings', 'credentialId', 'auth', 'createdAt', 'updatedAt']);
  const settings = validateSettings(value.settings);
  const validated = validateConfig({ app: 'git-pulse', version: 1, repo: value.repo, ...settings, auth: { mode: 'none' } });
  const base = {
    id: identifier(value.id), label: label(value.label, validated.repo), repo: validated.repo, settings,
    createdAt: timestamp(value.createdAt), updatedAt: timestamp(value.updatedAt),
  };
  if (own(value, 'credentialId')) {
    if (own(value, 'auth')) fail('仓库连接不能重复保存关联凭据与内联凭据');
    return { ...base, credentialId: identifier(value.credentialId) };
  }
  return { ...base, auth: validateAuth(value.auth) };
}

function makeStore(storage, kind) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') fail('浏览器本地存储不可用', 'STORAGE_UNAVAILABLE');
  const key = kind === 'profiles' ? PROFILE_STORE_KEY : CREDENTIAL_STORE_KEY;
  const checker = kind === 'profiles' ? checkedProfile : checkedCredential;

  function read() {
    let raw;
    try { raw = storage.getItem(key); }
    catch { fail('无法读取浏览器本地存储', 'STORAGE_UNAVAILABLE'); }
    if (raw === null || raw === undefined) return [];
    if (typeof raw !== 'string' || raw.length > MAX_STORE_BYTES || encoder.encode(raw).length > MAX_STORE_BYTES) fail('本地连接资料损坏，原文已保留', 'CORRUPT_STORE');
    try {
      const envelope = JSON.parse(raw);
      record(envelope, ['app', 'version', kind]);
      if (envelope.app !== 'git-pulse' || envelope.version !== 1 || !Array.isArray(envelope[kind]) || envelope[kind].length > MAX_RECORDS) throw new Error();
      const records = envelope[kind].map(checker);
      if (new Set(records.map(item => item.id)).size !== records.length) throw new Error();
      return records;
    } catch { fail('本地连接资料损坏，原文已保留', 'CORRUPT_STORE'); }
  }

  function write(records) {
    if (records.length > MAX_RECORDS) fail('本地连接资料数量已达上限', 'STORE_FULL');
    const raw = JSON.stringify({ app: 'git-pulse', version: 1, [kind]: records });
    if (encoder.encode(raw).length > MAX_STORE_BYTES) fail('本地连接资料过大，请减少保存的内容', 'STORE_FULL');
    try { storage.setItem(key, raw); }
    catch { fail('浏览器无法保存连接资料，请检查存储权限或空间', 'STORAGE_UNAVAILABLE'); }
  }

  return {
    list() { return read(); },
    get(id) {
      identifier(id);
      return read().find(item => item.id === id) || null;
    },
    save(input) {
      const allowed = kind === 'profiles'
        ? ['id', 'label', 'repo', 'settings', 'credentialId', 'auth', 'createdAt', 'updatedAt']
        : ['id', 'label', 'auth', 'createdAt', 'updatedAt'];
      record(input, allowed);
      const records = read(); // Corruption must never be replaced with an empty list.
      const suppliedId = input.id === undefined ? undefined : identifier(input.id);
      const existing = suppliedId ? records.find(item => item.id === suppliedId) : null;
      const id = suppliedId || nextId(kind === 'profiles' ? 'repo' : 'token', records);
      const now = new Date().toISOString();
      const value = {
        id,
        label: own(input, 'label') ? input.label : existing?.label,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      if (kind === 'profiles') {
        value.repo = own(input, 'repo') ? input.repo : existing?.repo;
        value.settings = own(input, 'settings') ? input.settings : existing?.settings || {};
        const reference = own(input, 'credentialId') ? input.credentialId : existing?.credentialId;
        if (reference !== undefined && reference !== null) {
          value.credentialId = identifier(reference);
          // Validate an explicitly supplied inline credential, then omit it.
          // Promoting a legacy profile must not leave a second plaintext copy.
          if (own(input, 'auth')) validateAuth(input.auth);
        } else {
          value.auth = own(input, 'auth') ? input.auth : existing?.auth || { mode: 'none' };
        }
      } else {
        value.auth = own(input, 'auth') ? input.auth : existing?.auth;
      }
      const normalized = checker(value);
      const index = records.findIndex(item => item.id === id);
      if (index < 0) records.push(normalized); else records[index] = normalized;
      write(records);
      return normalized;
    },
    remove(id) {
      identifier(id);
      const records = read();
      const remaining = records.filter(item => item.id !== id);
      if (remaining.length === records.length) return false;
      write(remaining);
      return true;
    },
  };
}

/** Caller saves only after a successful connection check; no API calls occur here. */
export function createProfileStore(storage) { return makeStore(storage, 'profiles'); }

/** One credential may be referenced by several repository profiles. */
export function createCredentialStore(storage) { return makeStore(storage, 'credentials'); }

/** Resolve before opening or sharing. The encrypted vault's repo is only its anchor. */
export function resolveProfileAuth(profile, credentialStore) {
  if (profile?.credentialId) {
    const credential = credentialStore.get(profile.credentialId);
    if (!credential) fail('关联的 Token 已不存在，请重新选择凭据', 'MISSING_CREDENTIAL');
    return validateAuth(credential.auth);
  }
  return validateAuth(profile?.auth || { mode: 'none' });
}
