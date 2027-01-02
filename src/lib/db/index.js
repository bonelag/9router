// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { retainLegacyOidcIssuer, rotateRestoredPasswordSessions, withoutPasswordInputs } from "./repos/settingsRepo.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { invalidateSettingsCache, exportSettings } from "./repos/settingsRepo.js";
import { invalidatePricingCache } from "./repos/pricingRepo.js";
import { invalidateObservabilityConfigCache } from "./repos/requestDetailsRepo.js";
import { resetTranslationCacheMemory } from "./repos/translationCacheRepo.js";
import { invalidateUsageCaches } from "./repos/usageRepo.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode, reorderProviderNodes,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, addCustomModelsBatch, deleteCustomModel, deleteCustomModelsBatch, deleteCustomModelsForProvider,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Deleted models
export {
  getDeletedModels, getDeletedByProvider, deleteOfficialModels, restoreOfficialModels,
} from "./repos/deletedModelsRepo.js";

// Per-model overrides (context window / effort / account selection)
export {
  getModelOverrides, getOverridesByProvider, getModelOverride,
  setModelOverride, deleteModelOverride,
} from "./repos/modelOverridesRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRecentLogs, clearAllUsageStats,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders, flushRequestDetails,
} from "./repos/requestDetailsRepo.js";

// User message translation cache (30-day retention)
export {
  getCachedTranslationsBatch,
  setCachedTranslationsBatch,
  pruneExpiredTranslationCache,
  getTranslationCacheStats,
  clearTranslationCache,
  resetTranslationCacheMemory,
  TRANSLATION_CACHE_TTL_MS,
  TRANSLATION_CACHE_RETENTION_DAYS,
} from "./repos/translationCacheRepo.js";

const KNOWN_KV_SCOPES = new Set([
  "modelAliases",
  "customModels",
  "mitmAlias",
  "pricing",
  "modelOverrides",
  "disabledModels",
  "deletedModels",
]);

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function apiKeyLimitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return {
    type: row.limitType,
    value: row.limitValue,
    reset: row.limitReset || "never",
  };
}

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const nowMs = Date.now();

  const out = {
    backupVersion: 2,
    settings: await exportSettings(db),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({
      ...parseJson(r.data, {}),
      id: r.id,
      provider: r.provider,
      authType: r.authType,
      name: r.name,
      email: r.email,
      priority: r.priority,
      isActive: r.isActive === 1 || r.isActive === true,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({
      ...parseJson(r.data, {}),
      id: r.id,
      type: r.type,
      name: r.name,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({
      ...parseJson(r.data, {}),
      id: r.id,
      isActive: r.isActive === 1 || r.isActive === true,
      testStatus: r.testStatus,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      note: r.note || null,
      machineId: r.machineId,
      isActive: r.isActive === 1 || r.isActive === true,
      createdAt: r.createdAt,
      access: keyAccessFromColumns(r.accessRestricted, r.accessAllow),
      limit: apiKeyLimitFromColumns(r),
      expiresAt: r.expiresAt || null,
    })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      models: parseJson(r.models, []),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
    modelOverrides: {},
    disabledModels: {},
    deletedModels: {},
    kvExtra: {},
    translationCache: db
      .all(
        `SELECT cacheKey, conversationId, targetLang, engine, sourceLength, translatedText, createdAt, lastUsedAt, expiresAt
         FROM translationCache
         WHERE expiresAt > ?
         ORDER BY lastUsedAt DESC`,
        [nowMs]
      )
      .map((r) => ({
        cacheKey: r.cacheKey,
        conversationId: r.conversationId || null,
        targetLang: r.targetLang || "en",
        engine: r.engine || null,
        sourceLength: Number(r.sourceLength || 0),
        translatedText: r.translatedText,
        createdAt: Number(r.createdAt || nowMs),
        lastUsedAt: Number(r.lastUsedAt || nowMs),
        expiresAt: Number(r.expiresAt || nowMs),
      })),
    usageDaily: {},
    totalRequestsLifetime: 0,
  };

  for (const r of db.all(`SELECT scope, key, value FROM kv`)) {
    if (r.scope === "modelAliases") {
      out.modelAliases[r.key] = parseJson(r.value);
    } else if (r.scope === "customModels") {
      const parsed = parseJson(r.value);
      if (parsed) out.customModels.push(parsed);
    } else if (r.scope === "mitmAlias") {
      out.mitmAlias[r.key] = parseJson(r.value, {});
    } else if (r.scope === "pricing") {
      out.pricing[r.key] = parseJson(r.value, {});
    } else if (r.scope === "modelOverrides") {
      out.modelOverrides[r.key] = parseJson(r.value, {});
    } else if (r.scope === "disabledModels") {
      out.disabledModels[r.key] = parseJson(r.value, []);
    } else if (r.scope === "deletedModels") {
      out.deletedModels[r.key] = parseJson(r.value, []);
    } else if (r.scope) {
      if (!out.kvExtra[r.scope]) out.kvExtra[r.scope] = {};
      out.kvExtra[r.scope][r.key] = parseJson(r.value);
    }
  }

  for (const r of db.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`)) {
    out.usageDaily[r.dateKey] = parseJson(r.data, {});
  }

  const totalLifeRow = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
  const parsedTotal = parseInt(totalLifeRow?.value ?? "0", 10);
  out.totalRequestsLifetime = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : 0;

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  if (payload.settings !== undefined && !isPlainObject(payload.settings)) {
    throw new Error("Invalid settings payload");
  }
  for (const field of [
    "providerConnections",
    "providerNodes",
    "proxyPools",
    "apiKeys",
    "combos",
    "customModels",
    "translationCache",
  ]) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) {
      throw new Error(`Invalid ${field} payload`);
    }
  }

  const db = await getAdapter();
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

const passwordChanged = db.transaction(() => {
    const changed = rotateRestoredPasswordSessions(db, payload.settings);
    retainLegacyOidcIssuer(db, payload.settings?.oidcIssuerUrl);
    // Wipe config tables + kv (keep _meta, usageHistory, usageDaily, requestDetails, translationCache unless payload replaces them)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv`);

    // Settings
    if (payload.settings) {
      db.run(
        `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        [stringifyJson(withoutPasswordInputs(payload.settings))]
      );
    }

    for (const c of payload.providerConnections || []) {
      if (!c?.id || !c?.provider) continue;
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          provider,
          authType || "oauth",
          name ?? null,
          email ?? null,
          priority ?? null,
          isActive === false || isActive === 0 ? 0 : 1,
          stringifyJson(rest),
          createdAt || nowIso,
          updatedAt || nowIso,
        ]
      );
    }

    for (const n of payload.providerNodes || []) {
      if (!n?.id) continue;
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type ?? null, name ?? null, stringifyJson(rest), createdAt || nowIso, updatedAt || nowIso]
      );
    }

    for (const p of payload.proxyPools || []) {
      if (!p?.id) continue;
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [
          id,
          isActive === false || isActive === 0 ? 0 : 1,
          testStatus ?? "unknown",
          stringifyJson(rest),
          createdAt || nowIso,
          updatedAt || nowIso,
        ]
      );
    }

    for (const k of payload.apiKeys || []) {
      if (!k?.id || !k?.key) continue;
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }

      let resolvedLimit = k.limit;
      if (resolvedLimit === undefined && k.limitType && Number(k.limitValue) > 0) {
        resolvedLimit = {
          type: k.limitType,
          value: k.limitValue,
          reset: k.limitReset || "never",
        };
      }
      let limitCols = [null, null, null];
      let expiresAtCol = null;
      if (resolvedLimit !== undefined || k.expiresAt !== undefined) {
        const limitCheck = validateKeyLimitInput({
          ...(resolvedLimit !== undefined ? { limit: resolvedLimit } : {}),
          ...(k.expiresAt !== undefined ? { expiresAt: k.expiresAt } : {}),
        });
        if (!limitCheck.ok) {
          throw new Error(`apiKeys ${k.id}: ${limitCheck.error}`);
        }
        if (limitCheck.value.limit) {
          limitCols = [
            limitCheck.value.limit.type,
            limitCheck.value.limit.value,
            limitCheck.value.limit.reset,
          ];
        }
        if (limitCheck.value.expiresAt !== undefined) {
          expiresAtCol = limitCheck.value.expiresAt;
        }
      }

      const cols = keyAccessToColumns(access);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          k.id,
          k.key,
          k.name ?? null,
          k.note ?? null,
          k.machineId ?? null,
          k.isActive === false || k.isActive === 0 ? 0 : 1,
          k.createdAt || nowIso,
          cols.accessRestricted,
          cols.accessAllow,
          ...limitCols,
          expiresAtCol,
        ]
      );
    }

    for (const c of payload.combos || []) {
      if (!c?.id || !c?.name) continue;
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [
          c.id,
          c.name,
          c.kind ?? null,
          stringifyJson(c.models || []),
          c.createdAt || nowIso,
          c.updatedAt || nowIso,
        ]
      );
    }

    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      if (!m?.providerAlias || !m?.id) continue;
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
    for (const [providerId, overrides] of Object.entries(payload.modelOverrides || {})) {
      if (!providerId || !isPlainObject(overrides) || Object.keys(overrides).length === 0) continue;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelOverrides', ?, ?)`, [providerId, stringifyJson(overrides)]);
    }
    for (const [providerAlias, ids] of Object.entries(payload.disabledModels || {})) {
      if (!providerAlias || !Array.isArray(ids)) continue;
      const cleanIds = [...new Set(ids.filter((id) => typeof id === "string" && id.trim()))];
      if (cleanIds.length === 0) continue;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('disabledModels', ?, ?)`, [providerAlias, stringifyJson(cleanIds)]);
    }
    for (const [providerAlias, ids] of Object.entries(payload.deletedModels || {})) {
      if (!providerAlias || !Array.isArray(ids)) continue;
      const cleanIds = [...new Set(ids.filter((id) => typeof id === "string" && id.trim()))];
      if (cleanIds.length === 0) continue;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('deletedModels', ?, ?)`, [providerAlias, stringifyJson(cleanIds)]);
    }
    for (const [scope, entries] of Object.entries(payload.kvExtra || {})) {
      if (!scope || KNOWN_KV_SCOPES.has(scope) || !isPlainObject(entries)) continue;
      for (const [k, v] of Object.entries(entries)) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES(?, ?, ?)`, [scope, k, stringifyJson(v)]);
      }
    }

    // Optional non-config tables: only replace when explicitly present in backup payload
    if (Array.isArray(payload.translationCache)) {
      db.run(`DELETE FROM translationCache`);
      for (const row of payload.translationCache) {
        if (
          !row ||
          typeof row.cacheKey !== "string" ||
          !row.cacheKey ||
          typeof row.translatedText !== "string" ||
          !row.translatedText
        ) {
          continue;
        }
        const expiresAt = Number(row.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue;
        db.run(
          `INSERT OR REPLACE INTO translationCache(cacheKey, conversationId, targetLang, engine, sourceLength, translatedText, createdAt, lastUsedAt, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            row.cacheKey,
            row.conversationId || null,
            row.targetLang || "en",
            row.engine || null,
            Number.isFinite(Number(row.sourceLength)) ? Math.max(0, Math.floor(Number(row.sourceLength))) : 0,
            row.translatedText,
            Number.isFinite(Number(row.createdAt)) ? Number(row.createdAt) : nowMs,
            Number.isFinite(Number(row.lastUsedAt)) ? Number(row.lastUsedAt) : nowMs,
            expiresAt,
          ]
        );
      }
    }

    if (isPlainObject(payload.usageDaily)) {
      db.run(`DELETE FROM usageDaily`);
      for (const [dateKey, dayData] of Object.entries(payload.usageDaily)) {
        if (!dateKey || !isPlainObject(dayData)) continue;
        db.run(`INSERT OR REPLACE INTO usageDaily(dateKey, data) VALUES(?, ?)`, [dateKey, stringifyJson(dayData)]);
      }
    }

    if (payload.totalRequestsLifetime !== undefined && payload.totalRequestsLifetime !== null) {
      const parsedTotal = Number(payload.totalRequestsLifetime);
      if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
        db.run(
          `INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [String(Math.floor(parsedTotal))]
        );
      }
    }
    return changed;
  });
  if (passwordChanged) db.flushSync?.();

  invalidateSettingsCache();
  invalidatePricingCache();
  invalidateObservabilityConfigCache();
  resetTranslationCacheMemory();
  invalidateUsageCaches();

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
