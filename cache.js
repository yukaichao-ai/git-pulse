import { validRepo } from './core.js';

const DATABASE = 'git-pulse-repository-cache-v1';
const STORE = 'repositories';
const VERSION = 1;
const DAY = 86400000;
const MAX_NODES = 15000;
const MAX_REFS = 10000;
const MAX_PAGES = 100;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const memoryStores = new Map();
let volatileId = 0;

function canonicalRepository(value) {
  if (typeof value !== 'string') return '';
  const safe = validRepo(value);
  return safe ? decodeURIComponent(safe).toLowerCase() : '';
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value) ? value.toLowerCase() : '';
const branch = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : '';
const header = value => typeof value === 'string' && value.length <= 8192 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : '';
const entries = value => value instanceof Map ? [...value] : Array.isArray(value) ? value : [];
const timestamp = (value, fallback = 0) => {
  const number = value instanceof Date ? value.getTime()
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= 8640000000000000 ? Math.floor(number) : fallback;
};

/** Only renderable repository data and conditional-request metadata enter storage. */
function sanitizeSnapshot(input, repo, now) {
  if (!isObject(input) || (input.repo !== undefined && canonicalRepository(input.repo) !== repo)) throw new Error('Invalid cache snapshot');
  const inputRefs = entries(input.refs), inputPages = entries(input.pages);
  if (inputRefs.length > MAX_REFS || inputPages.length > MAX_PAGES) throw new Error('Cache snapshot too large');
  const refs = new Map();
  for (const item of inputRefs) {
    if (Array.isArray(item) && branch(item[0]) && sha(item[1])) refs.set(item[0], sha(item[1]));
  }
  const heads = new Set(refs.values());
  const rawNodes = input.nodes instanceof Map ? [...input.nodes.values()] : Array.isArray(input.nodes) ? input.nodes : [];
  const nodes = new Map();
  let historyTrimmed = input.historyTrimmed === true;
  for (const node of rawNodes) {
    if (!isObject(node) || !sha(node.sha)) { historyTrimmed = true; continue; }
    // Oversized records stay visible as missing ancestry, never as invented commits.
    if (typeof node.message !== 'string' || node.message.length > 65536 || typeof node.author !== 'string' || node.author.length > 1024) {
      historyTrimmed = true;
      continue;
    }
    const parents = Array.isArray(node.parents) ? [...new Set(node.parents.map(sha).filter(Boolean))] : [];
    if (parents.length > 256) { historyTrimmed = true; continue; }
    nodes.set(sha(node.sha), {
      sha: sha(node.sha), parents, message: node.message, author: node.author,
      date: typeof node.date === 'string' && node.date.length <= 64 ? node.date : '',
    });
  }
  let selectedNodes = [...nodes.values()];
  if (selectedNodes.length > MAX_NODES) {
    selectedNodes.sort((a, b) => Number(heads.has(b.sha)) - Number(heads.has(a.sha))
      || (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0) || a.sha.localeCompare(b.sha));
    selectedNodes = selectedNodes.slice(0, MAX_NODES);
    historyTrimmed = true;
  }
  const pages = new Map();
  for (const item of inputPages) {
    if (!Array.isArray(item) || typeof item[0] !== 'string' || !/^\/branches\?per_page=100&page=(?:[1-9]\d?|100)$/.test(item[0])) continue;
    const page = item[1];
    if (!isObject(page) || !Array.isArray(page.data) || page.data.length > 100) continue;
    const data = page.data.filter(value => isObject(value) && branch(value.name) && sha(value.commit?.sha))
      .map(value => ({ name: value.name, commit: { sha: sha(value.commit.sha) } }));
    // A partial body must not be paired with a valid ETag: refetch that page instead.
    if (data.length !== page.data.length) continue;
    pages.set(item[0], { etag: header(page.etag), link: header(page.link), data });
  }
  const updatedAt = timestamp(input.updatedAt, now);
  return {
    repo, main: branch(input.main) || 'main', refs: [...refs], nodes: selectedNodes, pages: [...pages],
    checkedAt: Math.min(timestamp(input.checkedAt), updatedAt), updatedAt,
    repoETag: header(input.repoETag), private: typeof input.private === 'boolean' ? input.private : null,
    idleRounds: Math.max(0, Math.min(20, Math.floor(Number(input.idleRounds) || 0))), historyTrimmed,
  };
}

function safeGlobal(name) { try { return globalThis[name]; } catch { return null; } }
function limit(value, fallback, maximum) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(maximum, Math.floor(value)) || 1 : fallback; }
function memoryFor(name) {
  if (!memoryStores.has(name)) memoryStores.set(name, new Map());
  return memoryStores.get(name);
}
function payloadBytes(record) {
  return record.kind === 'public' && typeof record.payload === 'string' ? encoder.encode(record.payload).length
    : record.kind === 'encrypted' && record.payload instanceof Uint8Array ? record.payload.byteLength : 0;
}
function validRecord(record) {
  if (!isObject(record) || record.version !== VERSION || typeof record.key !== 'string'
    || !['public', 'encrypted', 'tombstone'].includes(record.kind)
    || !['updatedAt', 'savedAt', 'accessedAt', 'expiresAt'].every(key => typeof record[key] === 'number' && Number.isFinite(record[key]) && record[key] >= 0)
    || record.expiresAt <= record.savedAt || record.updatedAt > 8640000000000000) return false;
  if (record.kind === 'encrypted' && (!(record.salt instanceof Uint8Array) || record.salt.length !== 16
    || !(record.iv instanceof Uint8Array) || record.iv.length !== 12 || !(record.payload instanceof Uint8Array) || record.payload.length < 16)) return false;
  if (record.kind === 'public' && typeof record.payload !== 'string') return false;
  if (record.kind === 'tombstone' && record.payload !== undefined) return false;
  return record.bytes === payloadBytes(record) + 256;
}
function retained(records, now, limits, protectedKey = '') {
  const sorted = records.filter(record => validRecord(record) && record.expiresAt > now
    && record.savedAt + limits.ttlMs > now && record.bytes <= limits.maxBytes)
    .sort((a, b) => Number(b.key === protectedKey) - Number(a.key === protectedKey)
      || b.accessedAt - a.accessedAt || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
  const keep = new Map();
  let bytes = 0;
  for (const record of sorted) {
    if (keep.size < limits.maxEntries && bytes + record.bytes <= limits.maxBytes) { keep.set(record.key, record); bytes += record.bytes; }
  }
  return keep;
}
function trimMemory(memory, now, limits, protectedKey = '') {
  const keep = retained([...memory.values()], now, limits, protectedKey);
  for (const key of memory.keys()) if (!keep.has(key)) memory.delete(key);
}

function openDatabase(factory, name) {
  return new Promise(resolve => {
    let request, settled = false;
    const timer = setTimeout(() => finish(null), 1500);
    function finish(db) {
      if (settled) { try { db?.close(); } catch { /* Cache is optional. */ } return; }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    }
    try {
      if (!factory || typeof factory.open !== 'function') { finish(null); return; }
      request = factory.open(name, VERSION);
      request.onupgradeneeded = () => {
        try {
          if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'key' });
        } catch { try { request.transaction?.abort(); } catch { /* Opening will fall back to memory. */ } finish(null); }
      };
      request.onerror = request.onblocked = () => finish(null);
      request.onsuccess = () => finish(request.result);
    } catch { finish(null); }
  });
}

/**
 * Cache hits are never proof of authorization. Verify the repository with GitHub
 * before displaying a restored private graph or declaring a connection valid.
 * Credentials and derived keys stay in memory; only authenticated ciphertext is
 * persisted for token-bearing sessions. Anonymous snapshots require private:false.
 */
export async function openRepositoryCache({ repo: inputRepo, token = '', ttlMs = 7 * DAY, maxEntries = 16,
  maxBytes = 32 * 1024 * 1024, now = Date.now, indexedDB = safeGlobal('indexedDB'),
  cryptoImpl = safeGlobal('crypto'), dbName = DATABASE } = {}) {
  const repo = canonicalRepository(inputRepo);
  if (!repo || typeof token !== 'string' || token.length > 8192) throw new Error('仓库缓存参数无效');
  const hasCredential = Boolean(token);
  const limits = { ttlMs: limit(ttlMs, 7 * DAY, 90 * DAY), maxEntries: limit(maxEntries, 16, 100), maxBytes: limit(maxBytes, 32 * 1024 * 1024, 128 * 1024 * 1024) };
  const clock = () => timestamp(now(), Date.now());
  const name = typeof dbName === 'string' && dbName.length <= 200 ? dbName : DATABASE;
  const memory = memoryFor(name);
  let key, material = null, cipherKey = null, cipherSalt = null;
  try {
    const digest = new Uint8Array(await cryptoImpl.subtle.digest('SHA-256', encoder.encode(`git-pulse-cache-identity-v1\0${repo}\0${hasCredential ? 'token\0' + token : 'anonymous'}`)));
    key = 'git-pulse-cache-v1:' + [...digest].map(value => value.toString(16).padStart(2, '0')).join('');
    if (hasCredential) material = await cryptoImpl.subtle.importKey('raw', encoder.encode(token), 'HKDF', false, ['deriveKey']);
  } catch {
    key = hasCredential ? `git-pulse-cache-v1:memory:${Date.now()}:${++volatileId}` : `git-pulse-cache-v1:anonymous:${repo}`;
  }
  token = ''; // The application owns the credential; this handle keeps only CryptoKeys.
  let db = !hasCredential || material ? await openDatabase(indexedDB, name) : null;
  let closed = false, eligible = hasCredential && Boolean(material), localSnapshot = null, localVersion = -1;
  let queue = Promise.resolve();
  const activeTransactions = new Set();

  function disablePersistence() { const previous = db; db = null; try { previous?.close(); } catch { /* Ignore optional storage errors. */ } }
  if (db) {
    db.onversionchange = disablePersistence;
    db.onclose = disablePersistence;
  }
  function enqueue(fallback, operation) {
    const result = queue.then(async () => {
      if (closed) return fallback;
      try { return await operation(); } catch { return fallback; }
    });
    queue = result.then(() => {});
    return result;
  }
  function transaction(action) {
    return new Promise((resolve, reject) => {
      let tx, result;
      try {
        if (closed || !db) throw new Error();
        tx = db.transaction(STORE, 'readwrite');
        activeTransactions.add(tx);
        const store = tx.objectStore(STORE);
        tx.oncomplete = () => { activeTransactions.delete(tx); resolve(result); };
        tx.onerror = tx.onabort = () => { activeTransactions.delete(tx); reject(new Error('Cache storage unavailable')); };
        const request = store.getAll();
        request.onsuccess = () => {
          try { result = action(store, request.result); }
          catch { try { tx.abort(); } catch { reject(new Error('Cache storage unavailable')); } }
        };
      } catch { if (tx) activeTransactions.delete(tx); reject(new Error('Cache storage unavailable')); }
    });
  }
  function pruneStore(store, records, time, protectedKey = '') {
    const keep = retained(records, time, limits, protectedKey);
    for (const record of records) if (!keep.has(record.key)) store.delete(record.key);
    return keep;
  }
  async function derive(salt) {
    if (!material || closed) throw new Error();
    if (cipherKey && cipherSalt && salt.every((value, index) => value === cipherSalt[index])) return cipherKey;
    const derived = await cryptoImpl.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt,
      info: encoder.encode(`git-pulse-cache-payload-v1\0${repo}`) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    if (closed) throw new Error();
    cipherKey = derived;
    cipherSalt = new Uint8Array(salt);
    return derived;
  }
  const additionalData = record => encoder.encode(`git-pulse-cache-record-v1\0${key}\0${record.updatedAt}\0${record.savedAt}\0${record.expiresAt}`);
  async function encode(snapshot, time) {
    const record = { key, version: VERSION, kind: hasCredential ? 'encrypted' : 'public',
      updatedAt: snapshot.updatedAt, savedAt: time, accessedAt: time, expiresAt: time + limits.ttlMs };
    const raw = JSON.stringify(snapshot);
    if (encoder.encode(raw).length + 272 > limits.maxBytes) return null;
    if (hasCredential) {
      record.salt = cipherSalt ? new Uint8Array(cipherSalt) : cryptoImpl.getRandomValues(new Uint8Array(16));
      record.iv = cryptoImpl.getRandomValues(new Uint8Array(12));
      const encryptionKey = await derive(record.salt);
      record.payload = new Uint8Array(await cryptoImpl.subtle.encrypt({ name: 'AES-GCM', iv: record.iv,
        additionalData: additionalData(record), tagLength: 128 }, encryptionKey, encoder.encode(raw)));
    } else record.payload = raw;
    record.bytes = payloadBytes(record) + 256;
    return record;
  }
  async function decode(record) {
    if (!validRecord(record) || record.key !== key || record.kind === 'tombstone') return null;
    if (hasCredential !== (record.kind === 'encrypted')) throw new Error();
    const raw = hasCredential ? decoder.decode(await cryptoImpl.subtle.decrypt({ name: 'AES-GCM', iv: record.iv,
      additionalData: additionalData(record), tagLength: 128 }, await derive(record.salt), record.payload)) : record.payload;
    const snapshot = sanitizeSnapshot(JSON.parse(raw), repo, clock());
    if (snapshot.updatedAt !== record.updatedAt || (!hasCredential && snapshot.private !== false)) throw new Error();
    return snapshot;
  }
  async function discardCorrupt(record) {
    const mirrored = memory.get(key);
    if (!mirrored || (mirrored.updatedAt === record.updatedAt && mirrored.savedAt === record.savedAt)) memory.delete(key);
    if (!db || closed) return;
    try {
      await transaction((store, records) => {
        const current = records.find(item => item.key === key);
        if (current?.updatedAt === record.updatedAt && current?.savedAt === record.savedAt) store.delete(key);
      });
    } catch { if (!closed) disablePersistence(); }
  }

  return {
    key,
    get persistent() { return !closed && Boolean(db) && eligible; },
    load() {
      return enqueue(null, async () => {
        const time = clock();
        if (localSnapshot) {
          if (localSnapshot.expiresAt <= time) localSnapshot = null;
          else return sanitizeSnapshot(localSnapshot.snapshot, repo, time);
        }
        trimMemory(memory, time, limits);
        const mirroredBeforeRead = memory.get(key);
        let record;
        if (db) {
          try {
            record = await transaction((store, records) => {
              const current = pruneStore(store, records, time).get(key);
              if (!current) return null;
              const touched = { ...current, accessedAt: time };
              store.put(touched);
              return touched;
            });
            // A successful persistent miss must not resurrect a cleared memory copy.
            if (!record && memory.get(key) === mirroredBeforeRead) memory.delete(key);
          } catch { if (closed) return null; disablePersistence(); record = memory.get(key); }
        } else record = memory.get(key);
        if (!record || closed) return null;
        if (record.kind === 'tombstone') {
          memory.set(key, record);
          trimMemory(memory, time, limits, key);
          return null;
        }
        try {
          const snapshot = await decode(record);
          if (closed) return null;
          if (snapshot) {
            eligible = hasCredential || snapshot.private === false;
            memory.set(key, { ...record, accessedAt: time });
            trimMemory(memory, time, limits, key);
          }
          return snapshot;
        } catch { await discardCorrupt(record); return null; }
      });
    },
    save(input) {
      // Capture synchronously so callers can continue mutating their live Maps.
      let snapshot;
      try {
        snapshot = sanitizeSnapshot(input, repo, clock());
        if (encoder.encode(JSON.stringify(snapshot)).length + 272 > limits.maxBytes) return Promise.resolve(false);
      } catch { return Promise.resolve(false); }
      return enqueue(false, async () => {
        const time = clock();
        eligible = hasCredential ? Boolean(material) : snapshot.private === false;
        if (!eligible) {
          if (snapshot.updatedAt <= localVersion) return false;
          localVersion = snapshot.updatedAt;
          localSnapshot = { snapshot, expiresAt: time + limits.ttlMs };
          return true;
        }
        let record;
        try { record = await encode(snapshot, time); }
        catch {
          if (closed) return false;
          disablePersistence();
          eligible = false;
          if (snapshot.updatedAt <= localVersion) return false;
          localVersion = snapshot.updatedAt;
          localSnapshot = { snapshot, expiresAt: time + limits.ttlMs };
          return true;
        }
        if (!record || closed) return false;
        trimMemory(memory, time, limits);
        let accepted = true;
        if (db) {
          try {
            accepted = await transaction((store, records) => {
              const keep = pruneStore(store, records, time);
              const current = keep.get(key);
              if (current && current.updatedAt >= record.updatedAt) return false;
              const next = [...keep.values()].filter(item => item.key !== key).concat(record);
              pruneStore(store, next, time, key);
              store.put(record);
              return true;
            });
          } catch { if (closed) return false; disablePersistence(); }
        }
        if (!accepted || closed) return false;
        const current = memory.get(key);
        if (!current || current.updatedAt < record.updatedAt) memory.set(key, record);
        else if (!db && current.updatedAt >= record.updatedAt) return false;
        trimMemory(memory, time, limits, key);
        localSnapshot = null;
        return true;
      });
    },
    clear() {
      return enqueue(false, async () => {
        const time = clock();
        localSnapshot = null;
        localVersion = Math.max(localVersion, time);
        const tombstone = { key, version: VERSION, kind: 'tombstone', updatedAt: Math.max(time, memory.get(key)?.updatedAt || 0),
          savedAt: time, accessedAt: time, expiresAt: time + limits.ttlMs, bytes: 256 };
        if (db) {
          try {
            await transaction((store, records) => {
              const current = records.find(item => item.key === key);
              tombstone.updatedAt = Math.max(tombstone.updatedAt, current?.updatedAt || 0);
              pruneStore(store, records.filter(item => item.key !== key).concat(tombstone), time, key);
              store.put(tombstone);
            });
          } catch { if (closed) return false; disablePersistence(); }
        }
        if (closed) return false;
        // Retain only a bounded deletion marker so an older in-flight save cannot
        // repopulate cleared data. No repository payload or credential remains.
        memory.set(key, tombstone);
        trimMemory(memory, time, limits, key);
        cipherKey = null;
        cipherSalt = null;
        return true;
      });
    },
    close() {
      if (closed) return;
      closed = true;
      localSnapshot = null;
      material = cipherKey = cipherSalt = null;
      for (const tx of activeTransactions) { try { tx.abort(); } catch { /* A completed transaction is already safe. */ } }
      activeTransactions.clear();
      disablePersistence();
    },
  };
}
