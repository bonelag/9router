const cacheStore = new Map();
const inFlightStore = new Map();

const DEFAULT_STALE_TIME_MS = 15_000;

export function getCached(key, maxAgeMs = Infinity) {
  if (typeof window === "undefined") return undefined;
  const entry = cacheStore.get(key);
  if (!entry) return undefined;
  if (maxAgeMs !== Infinity && Date.now() - entry.updatedAt > maxAgeMs) {
    return undefined;
  }
  return entry.value;
}

export function hasCached(key, maxAgeMs = Infinity) {
  return getCached(key, maxAgeMs) !== undefined;
}

export function setCached(key, valueOrUpdater) {
  const prev = cacheStore.get(key)?.value;
  const next = typeof valueOrUpdater === "function" ? valueOrUpdater(prev) : valueOrUpdater;
  if (next === undefined) {
    cacheStore.delete(key);
    return undefined;
  }
  cacheStore.set(key, { value: next, updatedAt: Date.now() });
  return next;
}

export function invalidateCache(keyOrPrefix) {
  if (!keyOrPrefix) {
    cacheStore.clear();
    return;
  }
  for (const k of cacheStore.keys()) {
    if (
      k === keyOrPrefix ||
      k.startsWith(`${keyOrPrefix}?`) ||
      k.startsWith(`${keyOrPrefix}/`)
    ) {
      cacheStore.delete(k);
    }
  }
}

export async function fetchCached(
  key,
  fetcher,
  { force = false, staleTimeMs = DEFAULT_STALE_TIME_MS } = {}
) {
  if (!force) {
    const entry = cacheStore.get(key);
    if (entry && (staleTimeMs === Infinity || Date.now() - entry.updatedAt < staleTimeMs)) {
      return entry.value;
    }
    if (inFlightStore.has(key)) {
      return inFlightStore.get(key);
    }
  } else if (inFlightStore.has(key)) {
    return inFlightStore.get(key);
  }

  const promise = Promise.resolve()
    .then(() => fetcher())
    .then((data) => {
      if (data !== undefined) {
        cacheStore.set(key, { value: data, updatedAt: Date.now() });
      }
      return data;
    })
    .finally(() => {
      inFlightStore.delete(key);
    });

  inFlightStore.set(key, promise);
  return promise;
}

export async function fetchJsonCached(
  url,
  { force = false, staleTimeMs = DEFAULT_STALE_TIME_MS, fetchOptions } = {}
) {
  return fetchCached(
    url,
    async () => {
      const res = await fetch(url, fetchOptions);
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    { force, staleTimeMs }
  );
}

export function prefetchUrl(url, staleTimeMs = DEFAULT_STALE_TIME_MS) {
  if (typeof window === "undefined" || !url) return;
  const entry = cacheStore.get(url);
  if (entry && Date.now() - entry.updatedAt < staleTimeMs) return;
  if (inFlightStore.has(url)) return;
  fetchJsonCached(url, { staleTimeMs }).catch(() => {});
}

export function prefetchUrls(urls, staleTimeMs = DEFAULT_STALE_TIME_MS) {
  if (!Array.isArray(urls)) return;
  for (let i = 0; i < urls.length; i++) {
    prefetchUrl(urls[i], staleTimeMs);
  }
}

export function __clearClientCacheForTests() {
  cacheStore.clear();
  inFlightStore.clear();
}
