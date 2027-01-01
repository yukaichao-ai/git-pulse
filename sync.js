const BASE_INTERVAL = 15000;
const MAX_IDLE_INTERVAL = 300000;
const MANUAL_COOLDOWN = 3000;
const CHANNEL_NAME = 'git-pulse-sync-v1';

/** Milliseconds until another automatic check; API retry/reset floors belong to the caller. */
export function pollingDelay({ baseInterval = BASE_INTERVAL, idleRounds = 0, hidden = false, online = true, remaining = null, limit = null } = {}) {
  if (!online) return Infinity;
  const base = Number.isFinite(baseInterval) && baseInterval > 0 ? Math.max(BASE_INTERVAL, baseInterval) : BASE_INTERVAL;
  const rounds = Number.isFinite(idleRounds) ? Math.max(0, Math.min(20, Math.floor(idleRounds))) : 0;
  let delay = Math.max(base, Math.min(MAX_IDLE_INTERVAL, base * 2 ** Math.floor(rounds / 2)));
  if (hidden) delay = Math.max(delay, MAX_IDLE_INTERVAL);
  if (Number.isFinite(remaining)) {
    const fraction = Number.isFinite(limit) && limit > 0 ? remaining / limit : Infinity;
    if (remaining <= 10 || fraction <= 0.1) delay = Math.max(delay, 60000);
    if (remaining <= 5 || fraction <= 0.05) delay = Math.max(delay, MAX_IDLE_INTERVAL);
  }
  return delay;
}

function abortError() {
  return new DOMException('同步已取消', 'AbortError');
}

function finiteTime(value) {
  return Number.isFinite(value) && value >= 0;
}

/**
 * One lock per synchronization; only explicit waitForLock calls may queue.
 * `key` must be the opaque
 * credential-scoped cache namespace, never a token or private repository data.
 * The task writes its snapshot before returning it. It receives the latest
 * persisted snapshot and a signal that is aborted by close() or run's signal.
 */
export function createSyncCoordinator({
  key,
  readCache = async () => null,
  onUpdate = () => {},
  locks = globalThis.navigator?.locks,
  BroadcastChannel = globalThis.BroadcastChannel,
  now = Date.now,
  manualCooldownMs = MANUAL_COOLDOWN,
} = {}) {
  if (typeof key !== 'string' || !key) throw new TypeError('同步需要缓存命名空间');
  const cooldown = Number.isFinite(manualCooldownMs) && manualCooldownMs >= 0 ? manualCooldownMs : MANUAL_COOLDOWN;
  let closed = false, running = null, activeController = null, lastManualAt = -Infinity;
  let lockService = typeof locks?.request === 'function' ? locks : null;
  let channel = null;

  const receive = event => {
    const value = event?.data;
    if (closed || !value || value.namespace !== key || !finiteTime(value.revision)) return;
    // Notifications contain no cache contents; even extra received fields are discarded.
    try {
      Promise.resolve(onUpdate({ namespace: key, revision: value.revision })).catch(() => {});
    } catch { /* An observer must not break later notifications. */ }
  };
  try {
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(CHANNEL_NAME);
      if (typeof channel.addEventListener === 'function') channel.addEventListener('message', receive);
      else channel.onmessage = receive;
    }
  } catch { channel = null; }

  const notify = value => {
    if (closed || !channel || !value) return;
    const revision = finiteTime(value.updatedAt) ? value.updatedAt : value.checkedAt;
    if (!finiteTime(revision)) return;
    try { channel.postMessage({ namespace: key, revision }); } catch { /* Sharing is optional. */ }
  };

  async function perform(task, { manual, freshnessMs, signal, waitForLock }) {
    const controller = new AbortController();
    activeController = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const guard = () => {
      if (closed || controller.signal.aborted) throw abortError();
    };
    const execute = async () => {
      guard();
      // Storage being unavailable must not prevent a normal single-tab refresh.
      let cached = null;
      try { cached = await readCache(); } catch { /* Continue with in-memory app state. */ }
      guard();
      const freshness = manual ? cooldown : freshnessMs;
      const age = finiteTime(cached?.checkedAt) ? now() - cached.checkedAt : Infinity;
      if (age >= 0 && age < freshness) return { status: 'cached', value: cached };
      const value = await task({ cached, signal: controller.signal });
      guard();
      notify(value);
      return { status: 'updated', value };
    };
    try {
      guard();
      if (!lockService) return await execute();
      let entered = false;
      try {
        // Initial connections can await the current writer. Regular polling
        // never queues; Web Locks forbids combining ifAvailable with a signal.
        const options = waitForLock
          ? { mode: 'exclusive', signal: controller.signal }
          : { mode: 'exclusive', ifAvailable: true };
        return await lockService.request(`git-pulse-sync:${key}`, options, lock => {
          entered = true;
          guard();
          if (!lock) return { status: 'skipped', reason: 'locked' };
          return execute();
        });
      } catch (error) {
        // Only an unavailable lock API permits fallback. Never replay a failed task.
        if (entered) throw error;
        guard();
        lockService = null;
        return await execute();
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      if (activeController === controller) activeController = null;
    }
  }

  return {
    run(task, { manual = false, freshnessMs = BASE_INTERVAL, signal, waitForLock = false } = {}) {
      if (closed) return Promise.resolve({ status: 'skipped', reason: 'closed' });
      if (signal?.aborted) return Promise.reject(abortError());
      if (running) return Promise.resolve({ status: 'skipped', reason: 'busy' });
      const at = now();
      if (manual && at >= lastManualAt && at - lastManualAt < cooldown) return Promise.resolve({ status: 'skipped', reason: 'cooldown' });
      if (manual) lastManualAt = at;
      const freshness = Number.isFinite(freshnessMs) && freshnessMs >= 0 ? freshnessMs : BASE_INTERVAL;
      running = perform(task, { manual, freshnessMs: freshness, signal, waitForLock }).finally(() => { running = null; });
      return running;
    },
    close() {
      if (closed) return;
      closed = true;
      activeController?.abort();
      try {
        if (typeof channel?.removeEventListener === 'function') channel.removeEventListener('message', receive);
        else if (channel) channel.onmessage = null;
        channel?.close();
      } catch { /* Optional notification resources may already be unavailable. */ }
      channel = null;
    },
  };
}
