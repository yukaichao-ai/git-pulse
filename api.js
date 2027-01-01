import { validRepo } from './core.js';

const API_ROOT = 'https://api.github.com/repos/';
const NOT_FOUND = {
  repository: '仓库不可见：请核对 owner/repository，并在 Token 的 Repository access 中选择该仓库；Public repositories 不包含私有仓库',
  branches: '无法读取分支：请确认 Token 的 Repository access 包含该仓库，并设置 Contents: Read-only',
  history: '无法读取提交历史：提交可能已被移除；请核对 Token 的 Repository access 和 Contents: Read-only',
};

export class GitHubError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'GitHubError';
    Object.assign(this, details);
  }
}

export function abortError() {
  return new DOMException('会话已结束', 'AbortError');
}

function numberHeader(headers, name) {
  const raw = headers.get(name);
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function rateMetadata(headers, now = Date.now()) {
  const retry = headers.get('retry-after');
  let retryAt = 0;
  if (retry) {
    const seconds = Number(retry);
    retryAt = Number.isFinite(seconds) ? now + Math.max(0, seconds) * 1000 : Date.parse(retry) || 0;
  }
  return {
    remaining: numberHeader(headers, 'x-ratelimit-remaining'),
    limit: numberHeader(headers, 'x-ratelimit-limit'),
    resetAt: (numberHeader(headers, 'x-ratelimit-reset') || 0) * 1000,
    pollInterval: (numberHeader(headers, 'x-poll-interval') || 0) * 1000,
    retryAt,
  };
}

export function retryDelay(error, { interval = 15000, failures = 1, now = Date.now() } = {}) {
  if (error.http === 401 || (error.http === 403 && !error.rateLimited) || error.http === 404) return Infinity;
  const exponential = Math.min(300000, 60000 * 2 ** Math.min(4, Math.max(0, failures - 1)));
  const reset = error.remaining === 0 && error.resetAt ? Math.max(0, error.resetAt - now + 1000) : 0;
  const retry = error.retryAt ? Math.max(0, error.retryAt - now + 1000) : 0;
  return Math.max(interval, exponential, reset, retry);
}

/** Read-only GitHub client. Credentials can only be sent to api.github.com. */
export function createGitHubClient({ repo, token = '', signal, isCurrent = () => true, onRate = () => {}, fetchImpl = fetch, now = Date.now, timeout = 25000 }) {
  const safeRepo = validRepo(repo);
  if (!safeRepo) throw new Error('仓库应为 owner/repository');
  const baseURL = API_ROOT + safeRepo;
  let blockedUntil = 0;
  let lastRate = {};
  const guard = () => {
    if (signal?.aborted || !isCurrent()) throw abortError();
  };

  return {
    guard,
    async request(path = '', etag) {
      guard();
      if (path !== '' && !/^\/(?:branches|commits)(?:\?|$)/.test(path)) throw new Error('不支持的只读请求');
      // Report only the operation category, never the URL, headers or API body.
      const scope = path === '' ? 'repository' : path.startsWith('/branches') ? 'branches' : 'history';
      if (blockedUntil > now()) throw new GitHubError('GitHub 配额恢复前暂停请求', { ...lastRate, http: 429, rateLimited: true, retryAt: blockedUntil });
      const headers = { Accept: 'application/vnd.github+json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      if (etag) headers['If-None-Match'] = etag;
      const requestController = new AbortController();
      const abort = () => requestController.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, timeout);
      try {
        const response = await fetchImpl(baseURL + path, {
          method: 'GET', headers, signal: requestController.signal,
          credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        });
        guard();
        const rate = rateMetadata(response.headers, now());
        lastRate = rate;
        onRate(rate);
        if (rate.remaining === 0 && rate.resetAt > now()) blockedUntil = rate.resetAt + 1000;
        if (response.status === 304) return { unchanged: true, link: response.headers.get('link'), ...rate };
        if (!response.ok) {
          let secondaryLimit = false;
          if (response.status === 403) {
            try {
              const body = await response.json();
              guard();
              secondaryLimit = typeof body.message === 'string' && /rate limit|abuse detection/i.test(body.message);
            } catch (error) { if (error.name === 'AbortError') throw error; }
          }
          guard();
          const rateLimited = response.status === 429 || (response.status === 403 && (rate.remaining === 0 || rate.retryAt > now() || secondaryLimit));
          const message = response.status === 401 ? 'Token 无效或已过期，请重新连接'
            : response.status === 404 ? NOT_FOUND[scope]
            : rateLimited ? 'GitHub 暂时限流，已暂停并等待配额恢复'
            : response.status === 403 ? '读取权限不足，请核对 Contents: Read-only'
            : response.status === 409 ? '仓库尚无提交'
            : `GitHub 暂时不可用（HTTP ${response.status}）`;
          const error = new GitHubError(message, { http: response.status, scope, rateLimited, ...rate });
          if (rateLimited) blockedUntil = now() + retryDelay(error, { now: now() });
          throw error;
        }
        const data = await response.json();
        guard(); // A lock may happen while the response body is being decoded.
        return { data, etag: response.headers.get('etag'), link: response.headers.get('link') || '', ...rate };
      } catch (error) {
        guard();
        if (error.name === 'AbortError') throw new GitHubError('GitHub 请求超时，将自动重试');
        if (error instanceof GitHubError) throw error;
        throw new GitHubError('无法连接 GitHub，请检查网络后重试');
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    },
  };
}

/** Pagination follows the API's Link metadata; no foreign URL is ever fetched. */
export async function listBranches(client, cache = new Map(), maxPages = 100) {
  const refs = new Map();
  for (let page = 1; page <= maxPages; page++) {
    const path = `/branches?per_page=100&page=${page}`;
    const cached = cache.get(path);
    let response = await client.request(path, cached?.etag);
    client.guard();
    if (response.unchanged) {
      if (!cached) throw new GitHubError('分支缓存缺失，请重新连接');
      response = { ...cached, link: response.link ?? cached.link };
    } else cache.set(path, response);
    if (!Array.isArray(response.data)) throw new GitHubError('GitHub 返回了无法识别的分支数据');
    for (const branch of response.data) {
      if (typeof branch.name !== 'string' || !/^[a-f0-9]{40,64}$/i.test(branch.commit?.sha || '')) continue;
      refs.set(branch.name, branch.commit.sha);
    }
    // A full unchanged page can acquire a new page without changing its body.
    // Probe one further page in that case rather than silently missing new refs.
    if (!/rel\s*=\s*"next"/.test(response.link) && response.data.length < 100) {
      for (const key of cache.keys()) {
        const oldPage = Number(new URLSearchParams(key.split('?')[1]).get('page'));
        if (oldPage > page) cache.delete(key);
      }
      return refs;
    }
  }
  throw new GitHubError(`分支数量超出本次 ${maxPages * 100} 条读取上限`);
}

/** Bounded metadata backfill. An overlap stops paging, never invents ancestry. */
export async function readCommitWindow(client, { sha, known = new Set(), incremental = false, depth = 35, maxRequests = 1 } = {}) {
  if (!/^[a-f0-9]{40,64}$/i.test(sha || '')) throw new Error('无法识别的提交 SHA');
  const perPage = incremental ? 20 : Math.max(1, Math.min(100, Number(depth) || 35));
  const budget = Math.max(1, Math.min(3, Math.floor(Number(maxRequests) || 1)));
  const commits = [], seen = new Set();
  let requests = 0, reachedKnown = false, hasMore = false;
  for (let page = 1; page <= budget; page++) {
    let response;
    try { response = await client.request(`/commits?sha=${encodeURIComponent(sha)}&per_page=${perPage}&page=${page}`); }
    catch (error) { error.historyRequests = requests + 1; throw error; }
    client.guard();
    requests++;
    if (!Array.isArray(response.data)) throw new GitHubError('无法识别的提交历史');
    for (const commit of response.data) {
      if (!/^[a-f0-9]{40,64}$/i.test(commit?.sha || '')) continue;
      if (known.has(commit.sha)) reachedKnown = true;
      if (!seen.has(commit.sha)) { seen.add(commit.sha); commits.push(commit); }
    }
    hasMore = /rel\s*=\s*"next"/.test(response.link || '');
    if (!incremental || reachedKnown || !hasMore || response.data.length < perPage) break;
  }
  return { commits, requests, reachedKnown, incomplete: hasMore && !reachedKnown };
}
