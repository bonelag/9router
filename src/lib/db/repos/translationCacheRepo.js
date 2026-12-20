import { getAdapter } from "../driver.js";

export const TRANSLATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const TRANSLATION_CACHE_RETENTION_DAYS = 30;
const RAM_CACHE_MAX = 5000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const TOUCH_DEBOUNCE_MS = 60 * 60 * 1000; // 1 hour
const SQLITE_IN_CHUNK_SIZE = 400;

const CACHE_GLOBAL_KEY = "__nineRouterTranslationCache";

function getMemoryState() {
  if (!globalThis[CACHE_GLOBAL_KEY]) {
    globalThis[CACHE_GLOBAL_KEY] = {
      adapterRef: null,
      ram: new Map(),
      lastPrunedAt: 0,
    };
  }
  return globalThis[CACHE_GLOBAL_KEY];
}

function syncAdapter(db) {
  const state = getMemoryState();
  if (state.adapterRef !== db) {
    state.ram.clear();
    state.adapterRef = db;
    state.lastPrunedAt = 0;
  }
  return state;
}

function setRamEntry(state, cacheKey, entry) {
  if (state.ram.has(cacheKey)) state.ram.delete(cacheKey);
  state.ram.set(cacheKey, entry);
  while (state.ram.size > RAM_CACHE_MAX) {
    const oldestKey = state.ram.keys().next().value;
    if (oldestKey === undefined) break;
    state.ram.delete(oldestKey);
  }
}

export function resetTranslationCacheMemory() {
  const state = getMemoryState();
  state.ram.clear();
  state.lastPrunedAt = 0;
}

export async function pruneExpiredTranslationCache({ now = Date.now() } = {}) {
  const db = await getAdapter();
  const state = syncAdapter(db);

  for (const [key, entry] of state.ram.entries()) {
    if (!entry || entry.expiresAt <= now) {
      state.ram.delete(key);
    }
  }

  const res = db.run(`DELETE FROM translationCache WHERE expiresAt <= ?`, [now]);
  state.lastPrunedAt = now;
  return Number(res?.changes || 0);
}

/**
 * Batch-lookup cached translations by key (checks RAM LRU first, then SQLite).
 * Refreshes sliding 30-day expiry on active hits without rewriting unchanged hot entries every second.
 */
export async function getCachedTranslationsBatch(keys, options = {}) {
  const out = new Map();
  if (!Array.isArray(keys) || keys.length === 0) return out;

  const uniqueKeys = [...new Set(keys.filter((k) => typeof k === "string" && k.length > 0))];
  if (uniqueKeys.length === 0) return out;

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? TRANSLATION_CACHE_TTL_MS;
  const touchThresholdMs = options.touchThresholdMs ?? TOUCH_DEBOUNCE_MS;

  const db = await getAdapter();
  const state = syncAdapter(db);

  if (now - state.lastPrunedAt >= PRUNE_INTERVAL_MS) {
    try {
      db.run(`DELETE FROM translationCache WHERE expiresAt <= ?`, [now]);
      state.lastPrunedAt = now;
    } catch {
      // Ignore background prune failure
    }
  }

  const missesForSqlite = [];
  const toTouch = [];

  for (const key of uniqueKeys) {
    const cached = state.ram.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        setRamEntry(state, key, cached);
        out.set(key, cached);
        if (now - cached.lastUsedAt >= touchThresholdMs) {
          toTouch.push(key);
        }
        continue;
      }
      state.ram.delete(key);
    }
    missesForSqlite.push(key);
  }

  for (let i = 0; i < missesForSqlite.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = missesForSqlite.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.all(
      `SELECT cacheKey, conversationId, targetLang, engine, sourceLength, translatedText, createdAt, lastUsedAt, expiresAt
       FROM translationCache
       WHERE cacheKey IN (${placeholders}) AND expiresAt > ?`,
      [...chunk, now]
    );
    for (const row of rows) {
      const entry = {
        cacheKey: row.cacheKey,
        conversationId: row.conversationId || null,
        targetLang: row.targetLang || "en",
        engine: row.engine || null,
        sourceLength: Number(row.sourceLength || 0),
        translatedText: row.translatedText,
        createdAt: Number(row.createdAt || now),
        lastUsedAt: Number(row.lastUsedAt || now),
        expiresAt: Number(row.expiresAt || now + ttlMs),
      };
      setRamEntry(state, row.cacheKey, entry);
      out.set(row.cacheKey, entry);
      if (now - entry.lastUsedAt >= touchThresholdMs) {
        toTouch.push(row.cacheKey);
      }
    }
  }

  if (toTouch.length > 0) {
    const nextExpiresAt = now + ttlMs;
    try {
      db.transaction(() => {
        for (let i = 0; i < toTouch.length; i += SQLITE_IN_CHUNK_SIZE) {
          const chunk = toTouch.slice(i, i + SQLITE_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => "?").join(", ");
          db.run(
            `UPDATE translationCache
             SET lastUsedAt = ?, expiresAt = ?
             WHERE cacheKey IN (${placeholders}) AND expiresAt > ?`,
            [now, nextExpiresAt, ...chunk, now]
          );
        }
      });
      for (const key of toTouch) {
        const entry = state.ram.get(key);
        if (entry) {
          entry.lastUsedAt = now;
          entry.expiresAt = nextExpiresAt;
        }
      }
    } catch {
      // Non-fatal if touch update fails
    }
  }

  return out;
}

/**
 * Batch-insert/update translated segments in both RAM LRU and SQLite with 30-day expiry.
 */
export async function setCachedTranslationsBatch(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;

  const validEntries = entries.filter(
    (e) =>
      e &&
      typeof e.cacheKey === "string" &&
      e.cacheKey.length > 0 &&
      typeof e.translatedText === "string" &&
      e.translatedText.length > 0
  );
  if (validEntries.length === 0) return 0;

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? TRANSLATION_CACHE_TTL_MS;
  const expiresAt = now + ttlMs;

  const db = await getAdapter();
  const state = syncAdapter(db);

  db.transaction(() => {
    for (const item of validEntries) {
      const targetLang = item.targetLang || "en";
      const engine = item.engine || null;
      const conversationId = item.conversationId || null;
      const sourceLength = Number.isFinite(item.sourceLength) ? Math.max(0, Math.floor(item.sourceLength)) : 0;

      db.run(
        `INSERT INTO translationCache (
           cacheKey, conversationId, targetLang, engine, sourceLength, translatedText, createdAt, lastUsedAt, expiresAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cacheKey) DO UPDATE SET
           conversationId = COALESCE(excluded.conversationId, translationCache.conversationId),
           engine = COALESCE(excluded.engine, translationCache.engine),
           sourceLength = excluded.sourceLength,
           translatedText = excluded.translatedText,
           lastUsedAt = excluded.lastUsedAt,
           expiresAt = excluded.expiresAt`,
        [
          item.cacheKey,
          conversationId,
          targetLang,
          engine,
          sourceLength,
          item.translatedText,
          now,
          now,
          expiresAt,
        ]
      );

      setRamEntry(state, item.cacheKey, {
        cacheKey: item.cacheKey,
        conversationId,
        targetLang,
        engine,
        sourceLength,
        translatedText: item.translatedText,
        createdAt: now,
        lastUsedAt: now,
        expiresAt,
      });
    }
  });

  return validEntries.length;
}

export async function getTranslationCacheStats({ now = Date.now() } = {}) {
  const db = await getAdapter();
  syncAdapter(db);

  const row = db.get(
    `SELECT
       COUNT(*) AS cnt,
       COALESCE(SUM(LENGTH(translatedText) + LENGTH(cacheKey)), 0) AS totalBytes,
       MIN(createdAt) AS oldestCreatedAt,
       MAX(lastUsedAt) AS newestUsedAt
     FROM translationCache
     WHERE expiresAt > ?`,
    [now]
  );

  return {
    count: Number(row?.cnt || 0),
    totalBytes: Number(row?.totalBytes || 0),
    oldestCreatedAt: row?.oldestCreatedAt != null ? Number(row.oldestCreatedAt) : null,
    newestUsedAt: row?.newestUsedAt != null ? Number(row.newestUsedAt) : null,
    retentionDays: TRANSLATION_CACHE_RETENTION_DAYS,
  };
}

export async function clearTranslationCache() {
  const db = await getAdapter();
  const state = syncAdapter(db);
  state.ram.clear();
  const res = db.run(`DELETE FROM translationCache`);
  return Number(res?.changes || 0);
}
