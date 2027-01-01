import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { openRepositoryCache } from './cache.js';

const tokenA = 'synthetic-cache-token-a-only';
const tokenB = 'synthetic-cache-token-b-only';
const repo = 'fixture/observatory';
const start = 1700000000000;
const sha = number => number.toString(16).padStart(40, '0');
let serial = 0;

// A transactional storage fixture, not a replacement dependency. Separate opens
// share records, all writes commit atomically, and abort rolls back pending work.
function indexedDBFixture() {
  const databases = new Map();
  const fixture = {
    failTransactions: false,
    databases,
    records(name) { return databases.get(name)?.records; },
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let state = databases.get(name);
        const upgrade = !state;
        if (!state) { state = { records: new Map(), queue: [], running: false, stores: new Set() }; databases.set(name, state); }
        let closed = false;
        const db = {
          objectStoreNames: { contains: store => state.stores.has(store) },
          createObjectStore(store) { state.stores.add(store); },
          close() { closed = true; },
          transaction() {
            if (closed || fixture.failTransactions) throw new Error('synthetic-storage-failure-' + tokenA);
            const tx = { operations: [], active: false, ended: false, working: null };
            const schedule = action => {
              if (tx.ended) throw new Error('Transaction inactive');
              const operation = {};
              tx.operations.push(() => {
                operation.result = action(tx.working);
                operation.onsuccess?.({ target: operation });
              });
              return operation;
            };
            const finish = aborted => {
              if (tx.ended) return;
              tx.ended = true;
              if (!aborted) state.records = tx.working;
              queueMicrotask(() => {
                if (aborted) tx.onabort?.({ target: tx }); else tx.oncomplete?.({ target: tx });
                if (tx.active) state.running = false;
                pump();
              });
            };
            tx.objectStore = () => ({
              getAll: () => schedule(rows => structuredClone([...rows.values()])),
              put: value => {
                const copy = structuredClone(value);
                return schedule(rows => { rows.set(copy.key, copy); return copy.key; });
              },
              delete: key => schedule(rows => { rows.delete(key); }),
            });
            tx.abort = () => finish(true);
            tx.run = () => {
              tx.active = true;
              tx.working = structuredClone(state.records);
              const next = () => {
                if (tx.ended) return;
                const operation = tx.operations.shift();
                if (!operation) { finish(false); return; }
                try { operation(); } catch { finish(true); return; }
                queueMicrotask(next);
              };
              queueMicrotask(next);
            };
            function pump() {
              if (state.running) return;
              let next;
              while ((next = state.queue.shift())?.ended) { /* Skip aborted transactions. */ }
              if (!next) return;
              state.running = true;
              next.run();
            }
            state.queue.push(tx);
            queueMicrotask(pump);
            return tx;
          },
        };
        request.result = db;
        if (upgrade) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
  return fixture;
}

function snapshot(overrides = {}) {
  return {
    repo, main: 'main', private: true, checkedAt: start, updatedAt: start,
    refs: [['main', sha(2)]],
    nodes: [
      { sha: sha(2), parents: [sha(1)], message: 'Synthetic current commit', author: 'Fixture author', date: new Date(start).toISOString() },
      { sha: sha(1), parents: [], message: 'Synthetic root commit', author: 'Fixture author', date: new Date(start - 1000).toISOString() },
    ],
    pages: [['/branches?per_page=100&page=1', { etag: '"branches-v1"',
      link: '<https://api.github.com/repos/fixture/observatory/branches?page=2>; rel="next"',
      data: [{ name: 'main', commit: { sha: sha(2) } }] }]],
    repoETag: '"repository-v1"', idleRounds: 2, historyTrimmed: false,
    ...overrides,
  };
}
function harness(extra = {}) {
  const indexedDB = indexedDBFixture(), dbName = 'cache-test-' + (++serial);
  let time = start;
  const options = { repo, token: tokenA, indexedDB, dbName, cryptoImpl: webcrypto, now: () => time, ...extra };
  return { options, indexedDB, rows: () => indexedDB.records(dbName), advance: ms => { time += ms; }, setTime: value => { time = value; },
    open: overrides => openRepositoryCache({ ...options, ...overrides }) };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function delayedCrypto(method, entered, release) {
  return {
    getRandomValues: array => webcrypto.getRandomValues(array),
    subtle: Object.fromEntries(['digest', 'importKey', 'deriveKey', 'encrypt', 'decrypt'].map(name => [name,
      async (...args) => {
        if (name === method) { entered.resolve(); await release.promise; }
        return webcrypto.subtle[name](...args);
      }])),
  };
}

test('encrypted cache survives closing and reopening, preserving full branch pages and graph metadata', async () => {
  const h = harness();
  const first = await h.open();
  const source = snapshot();
  assert.equal(first.persistent, true);
  assert.equal(await first.save(source), true);
  first.close();
  assert.equal(first.persistent, false);
  const reopened = await h.open({ repo: 'Fixture/OBSERVATORY' });
  assert.equal(reopened.key, first.key, 'repository names are canonicalized');
  assert.deepEqual(await reopened.load(), source);
  const rows = [...h.rows().values()];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'encrypted');
  assert.equal(rows[0].salt.length, 16);
  assert.equal(rows[0].iv.length, 12);
  const persisted = JSON.stringify(rows);
  for (const secret of [tokenA, source.nodes[0].message, source.nodes[0].author, repo, 'branches-v1']) {
    assert.equal(persisted.includes(secret), false, 'private payload and credentials must not be plaintext');
  }
  reopened.close();
});

test('repository and credential namespaces isolate two tokens, anonymous access, and another repository', async () => {
  const h = harness();
  const a = await h.open(), b = await h.open({ token: tokenB }), anonymous = await h.open({ token: '' });
  const other = await h.open({ repo: 'fixture/other' });
  assert.equal(new Set([a.key, b.key, anonymous.key, other.key]).size, 4);
  for (const value of [a.key, b.key, anonymous.key, other.key]) {
    assert.equal(value.includes(tokenA), false);
    assert.equal(value.includes(tokenB), false);
  }
  await a.save(snapshot());
  assert.equal(await b.load(), null);
  assert.equal(await anonymous.load(), null);
  assert.equal(await other.load(), null);
  await b.save(snapshot({ main: 'token-b', updatedAt: start + 1 }));
  await anonymous.save(snapshot({ private: false, main: 'public', updatedAt: start + 2 }));
  assert.equal((await a.load()).main, 'main');
  assert.equal((await b.load()).main, 'token-b');
  assert.equal((await anonymous.load()).main, 'public');
  assert.equal([...h.rows().values()].filter(row => row.kind === 'public').length, 1);
  for (const cache of [a, b, anonymous, other]) cache.close();
});

test('public snapshots keep only allowed data and do not persist unknown visibility', async () => {
  const h = harness({ token: '' });
  const cache = await h.open();
  assert.equal(cache.persistent, false, 'public visibility must first be established');
  const source = snapshot({ private: false, token: tokenA, password: tokenB, arbitrary: 'remove', idleRounds: 999 });
  source.nodes[0].authorEmail = 'private@example.invalid';
  source.nodes[0].token = tokenA;
  source.pages[0][1].headers = { authorization: tokenA };
  source.pages[0][1].remaining = 4000;
  source.pages[0][1].data[0].commit.url = 'https://untrusted.invalid/' + tokenA;
  source.pages[0][1].data[0].protected = true;
  assert.equal(await cache.save(source), true);
  assert.equal(cache.persistent, true);
  const loaded = await cache.load();
  assert.equal(loaded.idleRounds, 20);
  assert.deepEqual(Object.keys(loaded.nodes[0]), ['sha', 'parents', 'message', 'author', 'date']);
  assert.deepEqual(Object.keys(loaded.pages[0][1]), ['etag', 'link', 'data']);
  assert.deepEqual(loaded.pages[0][1].data, [{ name: 'main', commit: { sha: sha(2) } }]);
  const raw = JSON.stringify([...h.rows().values()]);
  for (const secret of [tokenA, tokenB, 'private@example.invalid', 'authorization', 'protected']) assert.equal(raw.includes(secret), false);
  const unknown = await h.open({ repo: 'fixture/unknown' });
  assert.equal(await unknown.save(snapshot({ repo: 'fixture/unknown', private: undefined })), true);
  assert.equal(unknown.persistent, false);
  assert.equal((await unknown.load()).private, null);
  assert.equal(h.rows().has(unknown.key), false);
  cache.close(); unknown.close();
});

test('a malformed branch body loses its ETag instead of reusing a partial 304 page', async () => {
  const h = harness();
  const cache = await h.open();
  const source = snapshot();
  source.pages[0][1].data.push({ name: 'broken', commit: { sha: 'invalid' } });
  source.pages.push(['/commits?sha=main', { etag: '"forbidden"', data: [] }]);
  source.pages.push(['/branches?per_page=100&page=2', { etag: 'bad\r\nheader', link: '', data: [] }]);
  await cache.save(source);
  assert.deepEqual((await cache.load()).pages, [['/branches?per_page=100&page=2', { etag: '', link: '', data: [] }]]);
  cache.close();
});

test('private cache uses a new IV for each save and treats corrupted ciphertext as a cache miss', async () => {
  const h = harness();
  let cache = await h.open();
  await cache.save(snapshot());
  const before = h.rows().get(cache.key);
  h.advance(1);
  await cache.save(snapshot({ updatedAt: start + 1 }));
  const after = h.rows().get(cache.key);
  assert.notDeepEqual(after.iv, before.iv);
  cache.close();
  after.payload[0] ^= 1;
  cache = await h.open();
  assert.equal(await cache.load(), null);
  assert.equal(h.rows().has(cache.key), false, 'corrupt records are removed without exposing decryption errors');
  assert.equal(await cache.load(), null, 'a stale memory mirror cannot resurrect corrupt data');
  cache.close();
});

test('expired records are removed and do not survive a fresh handle', async () => {
  const h = harness({ ttlMs: 100 });
  const cache = await h.open();
  await cache.save(snapshot());
  h.advance(99);
  assert.ok(await cache.load());
  h.advance(1);
  assert.equal(await cache.load(), null);
  assert.equal(h.rows().size, 0, 'reads do not extend freshness TTL');
  const reopened = await h.open();
  assert.equal(await reopened.load(), null);
  cache.close(); reopened.close();
});

test('capacity evicts the least recently read repository and rejects oversized snapshots', async () => {
  const h = harness({ maxEntries: 2, maxBytes: 8000 });
  const a = await h.open(), b = await h.open({ repo: 'fixture/b' }), c = await h.open({ repo: 'fixture/c' });
  await a.save(snapshot());
  h.advance(1);
  await b.save(snapshot({ repo: 'fixture/b' }));
  h.advance(1);
  await a.load();
  h.advance(1);
  await c.save(snapshot({ repo: 'fixture/c' }));
  assert.equal(h.rows().size, 2);
  assert.equal(await b.load(), null);
  assert.ok(await a.load());
  assert.ok(await c.load());
  const huge = snapshot({ updatedAt: start + 10 });
  huge.nodes[0].message = 'x'.repeat(10000);
  assert.equal(await a.save(huge), false);
  assert.equal((await a.load()).nodes[0].message, 'Synthetic current commit');
  for (const cache of [a, b, c]) cache.close();
});

test('total stored byte budget is enforced independently of the entry count', async () => {
  const h = harness({ maxEntries: 10, maxBytes: 1800 });
  const a = await h.open(), b = await h.open({ repo: 'fixture/b' });
  assert.equal(await a.save(snapshot()), true);
  h.advance(1);
  assert.equal(await b.save(snapshot({ repo: 'fixture/b' })), true);
  assert.ok([...h.rows().values()].reduce((sum, row) => sum + row.bytes, 0) <= 1800);
  assert.equal(await a.load(), null);
  assert.ok(await b.load());
  a.close(); b.close();
});

test('history bounds retain branch heads and their real missing-parent boundary', async () => {
  const h = harness();
  const cache = await h.open();
  const source = snapshot({ refs: [['main', sha(1)]] });
  source.nodes = Array.from({ length: 15002 }, (_, index) => ({ sha: sha(index + 1), parents: [sha(index + 2)],
    author: 'Fixture', message: 'History', date: new Date(start + index * 1000).toISOString() }));
  await cache.save(source);
  const loaded = await cache.load();
  assert.equal(loaded.nodes.length, 15000);
  assert.equal(loaded.historyTrimmed, true);
  assert.ok(loaded.nodes.some(node => node.sha === sha(1)), 'old active heads survive trimming');
  const head = loaded.nodes.find(node => node.sha === sha(1));
  assert.deepEqual(head.parents, [sha(2)]);
  assert.equal(loaded.nodes.some(node => node.sha === sha(2)), false, 'missing ancestry is represented honestly');
  cache.close();
});

test('blocked IndexedDB and failed transactions degrade to bounded encrypted memory', async () => {
  const h = harness();
  const blocked = { open() { throw new Error('synthetic-blocked-' + tokenA); } };
  const cache = await h.open({ indexedDB: blocked });
  assert.equal(cache.persistent, false);
  assert.equal(await cache.save(snapshot()), true);
  assert.deepEqual(await cache.load(), snapshot());
  cache.close();
  const reopened = await h.open({ indexedDB: blocked });
  assert.deepEqual(await reopened.load(), snapshot());
  const live = await h.open();
  await live.save(snapshot({ updatedAt: start + 1 }));
  h.indexedDB.failTransactions = true;
  assert.equal((await live.load()).updatedAt, start + 1);
  assert.equal(live.persistent, false);
  assert.equal(await live.save(snapshot({ updatedAt: start + 2 })), true);
  assert.equal((await live.load()).updatedAt, start + 2);
  reopened.close(); live.close();
});

test('missing Web Crypto never creates plaintext persistence for a token-bearing session', async () => {
  const h = harness();
  const cache = await h.open({ cryptoImpl: null, maxBytes: 8000 });
  assert.equal(cache.persistent, false);
  assert.equal(cache.key.includes(tokenA), false);
  assert.equal(await cache.save(snapshot()), true);
  assert.deepEqual(await cache.load(), snapshot());
  const oversized = snapshot({ updatedAt: start + 1 });
  oversized.nodes[0].message = 'x'.repeat(10000);
  assert.equal(await cache.save(oversized), false);
  assert.equal(h.rows(), undefined, 'private storage is never opened without encryption');
  cache.close();
  assert.equal(await cache.load(), null);
  const reopened = await h.open({ cryptoImpl: null });
  assert.equal(await reopened.load(), null);
  reopened.close();
});

test('a delayed older encryption cannot overwrite a newer snapshot from another handle', async () => {
  const h = harness();
  const entered = deferred(), release = deferred();
  const older = await h.open({ cryptoImpl: delayedCrypto('encrypt', entered, release) });
  const newer = await h.open();
  const savingOld = older.save(snapshot());
  await entered.promise;
  assert.equal(await newer.save(snapshot({ updatedAt: start + 10, main: 'newer' })), true);
  release.resolve();
  assert.equal(await savingOld, false);
  assert.equal((await older.load()).main, 'newer');
  assert.equal(await newer.save(snapshot({ updatedAt: start + 10, main: 'same-version-late-write' })), false);
  assert.equal((await newer.load()).main, 'newer');
  older.close(); newer.close();
});

test('clear removes only the current namespace and prevents an older in-flight save from restoring it', async () => {
  const h = harness();
  const entered = deferred(), release = deferred();
  const pending = await h.open({ cryptoImpl: delayedCrypto('encrypt', entered, release) });
  const active = await h.open(), other = await h.open({ token: tokenB });
  await active.save(snapshot());
  await other.save(snapshot());
  const oldWrite = pending.save(snapshot({ updatedAt: start + 1 }));
  await entered.promise;
  h.advance(10);
  assert.equal(await active.clear(), true);
  assert.equal(await active.load(), null);
  const marker = h.rows().get(active.key);
  assert.equal(marker.kind, 'tombstone');
  assert.equal(marker.payload, undefined);
  release.resolve();
  assert.equal(await oldWrite, false);
  assert.equal(await pending.load(), null);
  assert.ok(await other.load());
  h.advance(1);
  assert.equal(await active.save(snapshot({ updatedAt: start + 11 })), true);
  assert.ok(await active.load());
  for (const cache of [pending, active, other]) cache.close();
});

test('a deletion marker written in another tab also clears the local fallback mirror', async () => {
  const h = harness();
  const cache = await h.open();
  await cache.save(snapshot());
  h.advance(1);
  // Another browsing context has its own module memory, so simulate only its IDB write.
  h.rows().set(cache.key, { key: cache.key, version: 1, kind: 'tombstone', updatedAt: start + 1,
    savedAt: start + 1, accessedAt: start + 1, expiresAt: start + 100000, bytes: 256 });
  assert.equal(await cache.load(), null);
  h.indexedDB.failTransactions = true;
  assert.equal(await cache.load(), null, 'storage failure cannot resurrect the pre-clear memory copy');
  cache.close();
});

test('closing cancels pending saves and late decrypts without restoring a locked graph', async () => {
  const h = harness();
  const entered = deferred(), release = deferred();
  const writer = await h.open({ cryptoImpl: delayedCrypto('encrypt', entered, release) });
  const pending = writer.save(snapshot());
  await entered.promise;
  writer.close();
  release.resolve();
  assert.equal(await pending, false);
  assert.equal(h.rows().size, 0);
  const live = await h.open();
  await live.save(snapshot());
  live.close();
  const decoding = deferred(), finishDecode = deferred();
  const reader = await h.open({ cryptoImpl: delayedCrypto('decrypt', decoding, finishDecode) });
  const reading = reader.load();
  await decoding.promise;
  reader.close();
  finishDecode.resolve();
  assert.equal(await reading, null);
  assert.equal(await reader.save(snapshot()), false);
  assert.equal(await reader.clear(), false);
});

test('invalid snapshots never leak their input or replace a usable cache', async () => {
  const h = harness();
  const cache = await h.open();
  await cache.save(snapshot());
  assert.equal(await cache.save(snapshot({ repo: 'fixture/different', updatedAt: start + 1 })), false);
  assert.equal(await cache.save({ get repo() { throw new Error(tokenA); } }), false);
  assert.equal((await cache.load()).repo, repo);
  await assert.rejects(openRepositoryCache({ repo: 'https://untrusted.invalid/' + tokenA, token: tokenA }), error => !String(error).includes(tokenA));
  cache.close();
});
