import test from 'node:test';
import assert from 'node:assert/strict';
import { pollingDelay, createSyncCoordinator } from './sync.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function lockManager() {
  const held = new Set(), requests = [], pending = new Map();
  const release = name => {
    const next = pending.get(name)?.shift();
    if (next) { next.clean(); next.resolve(); }
    else { held.delete(name); pending.delete(name); }
  };
  return {
    held, requests, pending,
    async request(name, options, task) {
      requests.push({ name, options });
      if (options.ifAvailable && options.signal) throw new DOMException('invalid lock options', 'NotSupportedError');
      if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
      if (held.has(name)) {
        if (options.ifAvailable) return task(null);
        await new Promise((resolve, reject) => {
          const queue = pending.get(name) || [];
          const clean = () => options.signal?.removeEventListener('abort', abort);
          const waiter = { resolve, clean };
          const abort = () => {
            const index = queue.indexOf(waiter);
            if (index !== -1) queue.splice(index, 1);
            clean(); reject(new DOMException('cancelled', 'AbortError'));
          };
          queue.push(waiter); pending.set(name, queue);
          options.signal?.addEventListener('abort', abort, { once: true });
        });
      } else held.add(name);
      try {
        if (options.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
        return await task({ name, mode: 'exclusive' });
      } finally { release(name); }
    },
  };
}

function broadcastService() {
  const channels = new Set(), messages = [];
  return class {
    static messages = messages;
    constructor(name) { this.name = name; channels.add(this); }
    addEventListener(type, listener) { if (type === 'message') this.listener = listener; }
    removeEventListener(type, listener) { if (type === 'message' && this.listener === listener) this.listener = null; }
    postMessage(data) {
      messages.push(data);
      for (const other of channels) if (other !== this && other.name === this.name) other.listener?.({ data });
    }
    close() { channels.delete(this); }
  };
}

test('automatic polling backs off every two unchanged rounds and returns to the selected base after activity', () => {
  for (const baseInterval of [15000, 30000, 60000]) {
    const waits = Array.from({ length: 13 }, (_, idleRounds) => pollingDelay({ baseInterval, idleRounds }));
    assert.equal(waits[0], baseInterval);
    assert.equal(waits[1], baseInterval);
    assert.equal(waits[2], baseInterval * 2);
    assert.equal(waits.at(-1), 300000);
    assert.ok(waits.every((wait, index) => wait >= baseInterval && wait <= 300000 && (!index || wait >= waits[index - 1])));
    assert.equal(pollingDelay({ baseInterval, idleRounds: 0 }), baseInterval);
  }
});

test('hidden tabs, offline state and scarce quota never shorten a delay', () => {
  assert.equal(pollingDelay({ hidden: true }), 300000);
  assert.equal(pollingDelay({ online: false }), Infinity);
  assert.equal(pollingDelay({ remaining: 50, limit: 500 }), 60000);
  assert.equal(pollingDelay({ remaining: 250, limit: 5000 }), 300000);
  assert.equal(pollingDelay({ remaining: 10 }), 60000);
  assert.equal(pollingDelay({ remaining: 5 }), 300000);
  assert.equal(pollingDelay({ remaining: 0 }), 300000);
  assert.equal(pollingDelay({ remaining: null, limit: null }), 15000);
  assert.equal(pollingDelay({ remaining: 4000, limit: 5000 }), 15000);
  assert.equal(pollingDelay({ baseInterval: 600000, hidden: true, idleRounds: 20 }), 600000);
  assert.equal(pollingDelay({ baseInterval: NaN, idleRounds: -5 }), 15000);
});

test('concurrent same-namespace tabs use one non-blocking lock and reread fresh cache inside it', async () => {
  const locks = lockManager(), gate = deferred(), started = deferred();
  let stored = null, calls = 0, reads = 0, now = 100000;
  const options = { key: 'opaque-account-repo', locks, BroadcastChannel: null, now: () => now, readCache: async () => { reads++; return stored; } };
  const first = createSyncCoordinator(options), second = createSyncCoordinator(options);
  const task = async () => { calls++; started.resolve(); await gate.promise; stored = { checkedAt: now, updatedAt: now }; return stored; };
  const firstResult = first.run(task);
  await started.promise;
  assert.deepEqual(await second.run(task), { status: 'skipped', reason: 'locked' });
  assert.deepEqual(await first.run(task), { status: 'skipped', reason: 'busy' });
  gate.resolve();
  assert.equal((await firstResult).status, 'updated');
  assert.equal((await second.run(task)).status, 'cached');
  assert.equal(calls, 1);
  assert.equal(reads, 2, 'a locked-out tab must not read potentially incomplete storage');
  assert.equal(locks.held.size, 0);
  assert.ok(locks.requests.every(({ options }) => options.mode === 'exclusive' && options.ifAvailable === true));
  assert.ok(locks.requests.every(({ options }) => !Object.hasOwn(options, 'signal')), 'ifAvailable and signal cannot be combined in Web Locks');
  now += 15000;
  assert.equal((await second.run(task)).status, 'updated');
  assert.equal(calls, 2);
  first.close(); second.close();
});

test('the lock protects each repository/credential namespace independently', async () => {
  const locks = lockManager(), gate = deferred(), started = deferred();
  const first = createSyncCoordinator({ key: 'account-a-repo', locks, BroadcastChannel: null });
  const second = createSyncCoordinator({ key: 'account-b-repo', locks, BroadcastChannel: null });
  const pending = first.run(async () => { started.resolve(); await gate.promise; });
  await started.promise;
  let called = false;
  assert.equal((await second.run(async () => { called = true; })).status, 'updated');
  assert.equal(called, true);
  gate.resolve(); await pending;
  first.close(); second.close();
});

test('two initial connections wait for one writer and the second reuses the completed cache', async () => {
  const locks = lockManager(), gate = deferred(), started = deferred();
  let stored = null, calls = 0, reads = 0;
  const options = { key: 'initial-pair', locks, BroadcastChannel: null, now: () => 100000, readCache: async () => { reads++; return stored; } };
  const first = createSyncCoordinator(options), second = createSyncCoordinator(options);
  const firstResult = first.run(async () => {
    calls++; started.resolve(); await gate.promise;
    stored = { checkedAt: 100000, updatedAt: 100000 }; return stored;
  }, { waitForLock: true });
  await started.promise;
  const secondResult = second.run(async () => { calls++; assert.fail('initial cache must be reused'); }, { waitForLock: true });
  assert.equal(locks.pending.get('git-pulse-sync:initial-pair')?.length, 1);
  assert.equal(reads, 1, 'the waiting initial connection reads only after the writer completes');
  gate.resolve();
  assert.equal((await firstResult).status, 'updated');
  assert.deepEqual(await secondResult, { status: 'cached', value: stored });
  assert.equal(calls, 1);
  assert.equal(reads, 2);
  assert.ok(locks.requests.every(({ options }) => options.signal && !Object.hasOwn(options, 'ifAvailable')));
  assert.equal(locks.held.size, 0);
  first.close(); second.close();
});

test('a cancelled queued connection is removed without disturbing the writer or future attempts', async () => {
  const locks = lockManager(), gate = deferred(), started = deferred(), controller = new AbortController();
  const options = { key: 'queued-cancel', locks, BroadcastChannel: null };
  const first = createSyncCoordinator(options), second = createSyncCoordinator(options);
  const firstResult = first.run(async () => { started.resolve(); await gate.promise; });
  await started.promise;
  const cancelled = second.run(async () => assert.fail('cancelled queued task'), { waitForLock: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(locks.held.size, 1, 'the first writer keeps its lock');
  assert.equal(locks.pending.get('git-pulse-sync:queued-cancel')?.length, 0);
  const retry = second.run(async () => 'after cancellation', { waitForLock: true });
  gate.resolve(); await firstResult;
  assert.deepEqual(await retry, { status: 'updated', value: 'after cancellation' });
  assert.equal(locks.held.size, 0);
  first.close(); second.close();
});

test('closing a queued connection aborts only its waiter', async () => {
  const locks = lockManager(), gate = deferred(), started = deferred();
  const options = { key: 'queued-close', locks, BroadcastChannel: null };
  const first = createSyncCoordinator(options), second = createSyncCoordinator(options);
  const firstResult = first.run(async () => { started.resolve(); await gate.promise; });
  await started.promise;
  const queued = second.run(async () => assert.fail('closed queued task'), { waitForLock: true });
  second.close();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(locks.held.size, 1);
  gate.resolve(); await firstResult;
  assert.equal(locks.held.size, 0);
  first.close();
});

test('zero freshness serializes explicit history backfill without skipping its task', async () => {
  const locks = lockManager(), stored = { checkedAt: 100000, updatedAt: 100000 };
  const coordinator = createSyncCoordinator({ key: 'history', locks, BroadcastChannel: null, now: () => 100000, readCache: async () => stored });
  let calls = 0;
  assert.equal((await coordinator.run(async ({ cached }) => { assert.equal(cached, stored); calls++; return stored; }, {
    manual: false, freshnessMs: 0, waitForLock: true,
  })).status, 'updated');
  assert.equal(calls, 1);
  coordinator.close();
});

test('manual checks bypass ordinary freshness but share a short persisted and local cooldown', async () => {
  const locks = lockManager();
  let now = 100000, calls = 0, stored = { checkedAt: 90000, updatedAt: 90000 };
  const options = { key: 'manual-test', locks, BroadcastChannel: null, now: () => now, readCache: async () => stored };
  const first = createSyncCoordinator(options), second = createSyncCoordinator(options);
  const task = async ({ cached }) => { assert.equal(cached, stored); calls++; stored = { checkedAt: now, updatedAt: now }; return stored; };
  assert.equal((await first.run(task, { freshnessMs: 60000 })).status, 'cached');
  assert.equal((await first.run(task, { manual: true, freshnessMs: 60000 })).status, 'updated');
  assert.deepEqual(await first.run(task, { manual: true }), { status: 'skipped', reason: 'cooldown' });
  assert.equal((await second.run(task, { manual: true })).status, 'cached');
  assert.equal(calls, 1);
  now += 3000;
  assert.equal((await second.run(task, { manual: true })).status, 'updated');
  assert.equal(calls, 2);
  first.close(); second.close();
});

test('task failures release the lock and are never replayed as a fallback', async () => {
  const locks = lockManager();
  let calls = 0;
  const coordinator = createSyncCoordinator({ key: 'task-failure', locks, BroadcastChannel: null });
  const failure = new Error('fixture failure');
  await assert.rejects(coordinator.run(async () => { calls++; throw failure; }), error => error === failure);
  assert.equal(calls, 1);
  assert.equal(locks.held.size, 0);
  assert.equal((await coordinator.run(async () => { calls++; })).status, 'updated');
  assert.equal(calls, 2);
  coordinator.close();
});

test('missing and blocked browser coordination APIs fall back to normal single-tab work', async () => {
  class BlockedChannel { constructor() { throw new Error('not available'); } }
  for (const locks of [null, {}, { request: async () => { throw new DOMException('blocked', 'SecurityError'); } }]) {
    let calls = 0;
    const coordinator = createSyncCoordinator({ key: 'unsupported', locks, BroadcastChannel: BlockedChannel, readCache: async () => { throw new Error('storage unavailable'); } });
    assert.equal((await coordinator.run(async ({ cached }) => { assert.equal(cached, null); calls++; })).status, 'updated');
    assert.equal(calls, 1);
    coordinator.close();
  }
});

test('one coordinator deduplicates concurrent calls even without Web Locks', async () => {
  const gate = deferred(), started = deferred();
  let calls = 0;
  const coordinator = createSyncCoordinator({ key: 'local-only', locks: null, BroadcastChannel: null });
  const pending = coordinator.run(async () => { calls++; started.resolve(); await gate.promise; });
  await started.promise;
  assert.deepEqual(await coordinator.run(async () => { calls++; }), { status: 'skipped', reason: 'busy' });
  gate.resolve(); await pending;
  assert.equal(calls, 1);
  coordinator.close();
});

test('broadcasts expose only namespace and a numeric revision, and ignore unrelated namespaces', async () => {
  const BroadcastChannel = broadcastService(), locks = lockManager(), received = [];
  const first = createSyncCoordinator({ key: 'opaque-namespace', locks, BroadcastChannel });
  const second = createSyncCoordinator({ key: 'opaque-namespace', locks, BroadcastChannel, onUpdate: value => received.push(value) });
  const unrelated = createSyncCoordinator({ key: 'another-namespace', locks, BroadcastChannel, onUpdate: () => assert.fail('wrong namespace') });
  await first.run(async () => ({ checkedAt: 100, updatedAt: 200, token: 'synthetic-private-token', nodes: [{ message: 'private fixture' }] }));
  assert.deepEqual(BroadcastChannel.messages, [{ namespace: 'opaque-namespace', revision: 200 }]);
  assert.deepEqual(received, [{ namespace: 'opaque-namespace', revision: 200 }]);
  const sender = new BroadcastChannel('git-pulse-sync-v1');
  sender.postMessage({ namespace: 'opaque-namespace', revision: 201, token: 'extra-field' });
  sender.postMessage({ namespace: 'opaque-namespace', revision: 'not-a-time' });
  assert.deepEqual(received.at(-1), { namespace: 'opaque-namespace', revision: 201 });
  assert.equal(received.length, 2);
  first.close(); second.close(); unrelated.close(); sender.close();
});

test('cancelled tasks release the lock and a later run can still succeed', async () => {
  const locks = lockManager(), controller = new AbortController(), started = deferred();
  const coordinator = createSyncCoordinator({ key: 'cancelled', locks, BroadcastChannel: null });
  const pending = coordinator.run(({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
    started.resolve();
  }), { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(locks.held.size, 0);
  assert.equal((await coordinator.run(async () => ({ checkedAt: 10 }))).status, 'updated');
  coordinator.close();
});

test('closing aborts an active task and never broadcasts its late result', async () => {
  const locks = lockManager(), BroadcastChannel = broadcastService(), gate = deferred(), started = deferred();
  const coordinator = createSyncCoordinator({ key: 'closed', locks, BroadcastChannel });
  let taskSignal;
  const pending = coordinator.run(async ({ signal }) => { taskSignal = signal; started.resolve(); await gate.promise; return { checkedAt: 100 }; });
  await started.promise;
  coordinator.close();
  assert.equal(taskSignal.aborted, true);
  gate.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(locks.held.size, 0);
  assert.deepEqual(BroadcastChannel.messages, []);
  assert.deepEqual(await coordinator.run(async () => assert.fail('closed task')), { status: 'skipped', reason: 'closed' });
  const replacement = createSyncCoordinator({ key: 'closed', locks, BroadcastChannel });
  assert.equal((await replacement.run(async () => ({ checkedAt: 101 }))).status, 'updated');
  replacement.close();
});

test('aborting while waiting for storage prevents work and releases the acquired lock', async () => {
  const locks = lockManager(), gate = deferred(), reading = deferred(), controller = new AbortController();
  const coordinator = createSyncCoordinator({ key: 'storage-cancel', locks, BroadcastChannel: null, readCache: async () => { reading.resolve(); await gate.promise; return null; } });
  const pending = coordinator.run(async () => assert.fail('aborted task'), { signal: controller.signal });
  await reading.promise;
  controller.abort(); gate.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(locks.held.size, 0);
  coordinator.close();
});

test('cancellation before an asynchronous lock callback prevents a request without a lock signal', async () => {
  const gate = deferred(), requested = deferred(), controller = new AbortController();
  const locks = { request: async (name, options, task) => { requested.resolve(); await gate.promise; return task({ name }); } };
  const coordinator = createSyncCoordinator({ key: 'callback-cancel', locks, BroadcastChannel: null });
  const pending = coordinator.run(async () => assert.fail('cancelled callback task'), { signal: controller.signal });
  await requested.promise;
  controller.abort(); gate.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await coordinator.run(async () => null)).status, 'updated');
  coordinator.close();
});

test('future timestamps are not accepted as fresh indefinitely', async () => {
  const coordinator = createSyncCoordinator({ key: 'clock-change', locks: null, BroadcastChannel: null, now: () => 100, readCache: async () => ({ checkedAt: 1000 }) });
  let called = false;
  await coordinator.run(async () => { called = true; });
  assert.equal(called, true);
  coordinator.close();
});
