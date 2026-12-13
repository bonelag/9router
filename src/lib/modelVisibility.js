import { PROVIDER_ID_TO_ALIAS } from "@/shared/constants/models";
import { ALIAS_TO_ID, getProviderAlias, resolveProviderId } from "@/shared/constants/providers";

export const ALL_MODELS_WILDCARD = "*";

/**
 * Collect all storage/lookup alias keys associated with a provider
 * (provider ID, static alias, runtime alias, resolved IDs, and custom prefixes).
 *
 * @param {string} providerId
 * @param {string[]} [extraKeys]
 * @returns {string[]}
 */
export function collectProviderKeys(providerId, extraKeys = []) {
  const keys = new Set();
  const addKey = (val) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed) return;
    keys.add(trimmed);
  };

  for (const candidate of [providerId, ...extraKeys]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    addKey(trimmed);
    addKey(PROVIDER_ID_TO_ALIAS[trimmed]);
    addKey(getProviderAlias(trimmed));
    addKey(ALIAS_TO_ID[trimmed]);
    addKey(resolveProviderId(trimmed));
  }

  return Array.from(keys);
}

/**
 * Check whether any provider key has an all-models wildcard ("*") entry.
 *
 * @param {Record<string, string[]>} mapByAlias
 * @param {string[]} providerKeys
 * @returns {boolean}
 */
export function hasProviderWildcard(mapByAlias, providerKeys) {
  if (!mapByAlias || typeof mapByAlias !== "object") return false;
  for (const key of providerKeys) {
    const list = mapByAlias[key];
    if (Array.isArray(list) && list.includes(ALL_MODELS_WILDCARD)) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a model ID (bare, prefixed, or covered by wildcard "*") is in a per-provider list map.
 *
 * @param {Record<string, string[]>} mapByAlias
 * @param {string[]} providerKeys
 * @param {string} modelId
 * @returns {boolean}
 */
export function isModelInList(mapByAlias, providerKeys, modelId) {
  if (!mapByAlias || typeof mapByAlias !== "object" || !modelId) return false;
  const candidateIds = new Set([modelId]);
  for (const prefix of providerKeys) {
    candidateIds.add(`${prefix}/${modelId}`);
  }
  for (const key of providerKeys) {
    const list = mapByAlias[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    if (list.includes(ALL_MODELS_WILDCARD)) return true;
    for (const candidate of candidateIds) {
      if (list.includes(candidate)) return true;
    }
  }
  return false;
}

/**
 * Check whether a model is suppressed by either deletedModels or disabledModels.
 *
 * @param {Record<string, string[]>} disabledByAlias
 * @param {Record<string, string[]>} deletedByAlias
 * @param {string[]} providerKeys
 * @param {string} modelId
 * @returns {boolean}
 */
export function isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, modelId) {
  return (
    isModelInList(deletedByAlias, providerKeys, modelId) ||
    isModelInList(disabledByAlias, providerKeys, modelId)
  );
}

/**
 * Decide whether live-catalog resolution should be skipped for a provider:
 * - Always skip if disabled/deleted carries the "*" wildcard for any of its keys.
 * - For noAuth providers (e.g. OpenCode), also skip when every static model and
 *   every custom/alias model is already suppressed — handles legacy DB rows saved
 *   before "*" existed so new upstream live models do not leak back into /v1/models.
 */
export function shouldSuppressLiveCatalog({
  providerModels = [],
  customModelIds = [],
  aliasModelIds = [],
  disabledByAlias = {},
  deletedByAlias = {},
  providerKeys = [],
  isNoAuth = false,
}) {
  if (
    hasProviderWildcard(disabledByAlias, providerKeys) ||
    hasProviderWildcard(deletedByAlias, providerKeys)
  ) {
    return true;
  }

  if (isNoAuth === true && Array.isArray(providerModels) && providerModels.length > 0) {
    const allStaticSuppressed = providerModels.every(
      (m) => m?.id && isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, m.id)
    );
    if (!allStaticSuppressed) return false;

    const allCustomSuppressed = (Array.isArray(customModelIds) ? customModelIds : []).every((id) =>
      isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, id)
    );
    if (!allCustomSuppressed) return false;

    const allAliasSuppressed = (Array.isArray(aliasModelIds) ? aliasModelIds : []).every((id) =>
      isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, id)
    );
    return allAliasSuppressed;
  }

  return false;
}
