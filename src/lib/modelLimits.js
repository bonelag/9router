import { PROVIDER_ID_TO_ALIAS } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import * as localDb from "@/lib/localDb";
import * as modelOverridesDb from "@/lib/modelOverridesDb";
import { normalizeOverrideModelId } from "@/lib/db/repos/modelOverridesRepo.js";
import { DEFAULT_CAPABILITIES, getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

export const BUILTIN_ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

export function isCompatibleProviderId(providerId) {
  return Boolean(
    providerId
    && (isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId))
  );
}

export async function safeCallMethod(mod, methodName, fallback) {
  try {
    const fn = mod?.[methodName];
    if (typeof fn !== "function") return fallback;
    const res = await fn();
    return res ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Build bidirectional maps between user-defined custom provider prefixes / built-in
 * aliases and canonical provider ids. Built-in aliases are protected from being
 * hijacked by user-defined custom prefixes.
 */
export function buildProviderAliasIndex(providerNodes = [], connections = []) {
  const aliasToProviderId = { ...BUILTIN_ALIAS_TO_PROVIDER_ID };
  const providerIdToPrefix = {};

  // Match chat/LLM compatible nodes ahead of embedding nodes when a prefix collides.
  const orderedNodes = Array.isArray(providerNodes)
    ? [
        ...providerNodes.filter((n) => n?.type !== "custom-embedding"),
        ...providerNodes.filter((n) => n?.type === "custom-embedding"),
      ]
    : [];

  for (const node of orderedNodes) {
    if (!node?.id) continue;
    aliasToProviderId[node.id] = node.id;
    const prefix = typeof node.prefix === "string" ? node.prefix.trim() : "";
    if (!prefix) continue;
    providerIdToPrefix[node.id] = prefix;
    if (!Object.hasOwn(BUILTIN_ALIAS_TO_PROVIDER_ID, prefix) && !aliasToProviderId[prefix]) {
      aliasToProviderId[prefix] = node.id;
    }
  }

  for (const conn of Array.isArray(connections) ? connections : []) {
    if (conn?.isActive === false || !conn?.provider) continue;
    const prefix = typeof conn?.providerSpecificData?.prefix === "string"
      ? conn.providerSpecificData.prefix.trim()
      : "";
    if (!prefix) continue;
    if (!providerIdToPrefix[conn.provider] && isCompatibleProviderId(conn.provider)) {
      providerIdToPrefix[conn.provider] = prefix;
    }
    if (!Object.hasOwn(BUILTIN_ALIAS_TO_PROVIDER_ID, prefix) && !aliasToProviderId[prefix]) {
      aliasToProviderId[prefix] = conn.provider;
    }
  }

  return { aliasToProviderId, providerIdToPrefix };
}

/**
 * Look up a per-model override across candidate provider keys (canonical id,
 * static alias, custom prefix), matching both raw and effort-stripped model ids.
 */
export function getOverrideEntry(overrides, providerKeys, modelId) {
  if (!overrides || !modelId) return null;
  const cleanId = normalizeOverrideModelId(modelId);
  for (const key of providerKeys) {
    if (!key) continue;
    const byModel = overrides[key];
    if (!byModel) continue;
    if (byModel[modelId]) return byModel[modelId];
    if (cleanId && cleanId !== modelId && byModel[cleanId]) return byModel[cleanId];
  }
  return null;
}

export function applyContextWindowOverride(caps, override) {
  if (!caps || !Number.isFinite(override?.contextWindow) || override.contextWindow <= 0) return caps;
  return { ...caps, contextWindow: override.contextWindow };
}

/**
 * Resolve model capabilities strictly honoring:
 * general/default model capabilities < per-model user override.
 */
export function resolveCapabilitiesWithOverride({
  providerId = null,
  modelId,
  catalogProvider = providerId,
  outputAlias = null,
  staticAlias = null,
  overrides = null,
}) {
  const cleanModelId = normalizeOverrideModelId(modelId) || modelId;
  const lookupModelId = cleanModelId || modelId;
  const caps = getCapabilitiesForModel(providerId, lookupModelId, catalogProvider);
  const resolvedStaticAlias = staticAlias || (providerId ? (PROVIDER_ID_TO_ALIAS[providerId] || providerId) : null);
  const override = getOverrideEntry(overrides, [providerId, resolvedStaticAlias, outputAlias], modelId);
  return applyContextWindowOverride(caps, override);
}

export function comboSeatCapabilities(seat, overrides = null, aliasIndex = null) {
  if (typeof seat !== "string") return null;
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  const alias = seat.slice(0, slash);
  const providerId = aliasIndex?.aliasToProviderId?.[alias] || BUILTIN_ALIAS_TO_PROVIDER_ID[alias] || alias;
  const modelId = seat.slice(slash + 1);
  const catalogProvider = isCompatibleProviderId(providerId) ? alias : providerId;
  return resolveCapabilitiesWithOverride({
    providerId,
    modelId,
    catalogProvider,
    outputAlias: alias,
    overrides,
  });
}

// Nested combo names are valid seats — expand them (cycle-guarded) so the
// advertised limits equal the min across every reachable seat.
export function comboSeatLimits(combo, combosByName, visiting = new Set(), overrides = null, aliasIndex = null) {
  const name = typeof combo?.name === "string" ? combo.name : null;
  if (name) {
    if (visiting.has(name)) return { contextWindow: undefined, maxOutput: undefined };
    visiting.add(name);
  }

  let contextWindow = Infinity;
  let maxOutput = Infinity;
  try {
    for (const seat of Array.isArray(combo?.models) ? combo.models : []) {
      if (typeof seat !== "string") continue;
      const slash = seat.indexOf("/");
      if (slash <= 0) {
        const nested = combosByName?.get(seat);
        if (nested) {
          const nestedLimits = comboSeatLimits(nested, combosByName, visiting, overrides, aliasIndex);
          if (Number.isFinite(nestedLimits.contextWindow)) contextWindow = Math.min(contextWindow, nestedLimits.contextWindow);
          if (Number.isFinite(nestedLimits.maxOutput)) maxOutput = Math.min(maxOutput, nestedLimits.maxOutput);
          continue;
        }
      }
      const caps = comboSeatCapabilities(seat, overrides, aliasIndex)
        || resolveCapabilitiesWithOverride({ modelId: seat, overrides });
      if (Number.isFinite(caps?.contextWindow)) contextWindow = Math.min(contextWindow, caps.contextWindow);
      if (Number.isFinite(caps?.maxOutput)) maxOutput = Math.min(maxOutput, caps.maxOutput);
    }
  } finally {
    if (name) visiting.delete(name);
  }

  return {
    contextWindow: Number.isFinite(contextWindow) ? contextWindow : undefined,
    maxOutput: Number.isFinite(maxOutput) ? maxOutput : undefined,
  };
}

export function buildOpenCodeLimit(caps) {
  const context = Number.isFinite(caps?.contextWindow) && caps.contextWindow > 0
    ? Math.floor(caps.contextWindow)
    : DEFAULT_CAPABILITIES.contextWindow;
  const limit = { context };
  if (Number.isFinite(caps?.maxOutput) && caps.maxOutput > 0) {
    limit.output = Math.floor(caps.maxOutput);
  }
  return limit;
}

/**
 * Resolve OpenCode `limit` and thinking levels for any 9Router model string:
 * "customPrefix/modelId", "providerAlias/modelId", "nodeId/modelId", combo name,
 * model alias, or bare model id.
 */
export function resolveOpenCodeModelEntryMeta(modelKey, context = {}, visiting = new Set()) {
  if (!modelKey || typeof modelKey !== "string") return null;
  const trimmed = modelKey.trim();
  if (!trimmed || visiting.has(trimmed)) {
    const fallbackCaps = { ...DEFAULT_CAPABILITIES };
    return {
      providerId: null,
      modelId: trimmed,
      caps: fallbackCaps,
      limit: buildOpenCodeLimit(fallbackCaps),
      thinkingLevels: null,
    };
  }

  visiting.add(trimmed);
  try {
    const {
      aliasIndex = { aliasToProviderId: BUILTIN_ALIAS_TO_PROVIDER_ID, providerIdToPrefix: {} },
      combosByName = new Map(),
      modelAliases = {},
      modelOverrides = {},
    } = context;

    const slash = trimmed.indexOf("/");
    if (slash > 0) {
      const alias = trimmed.slice(0, slash);
      const rawModelId = trimmed.slice(slash + 1);
      const providerId = aliasIndex.aliasToProviderId?.[alias] || alias;
      const catalogProvider = isCompatibleProviderId(providerId) ? alias : providerId;
      const caps = resolveCapabilitiesWithOverride({
        providerId,
        modelId: rawModelId,
        catalogProvider,
        outputAlias: alias,
        overrides: modelOverrides,
      });
      const cleanModelId = normalizeOverrideModelId(rawModelId) || rawModelId;
      const levels = getThinkingLevels(providerId, cleanModelId);
      return {
        providerId,
        modelId: cleanModelId,
        caps,
        limit: buildOpenCodeLimit(caps),
        thinkingLevels: Array.isArray(levels) && levels.length > 0 ? levels : null,
      };
    }

    const combo = combosByName instanceof Map ? combosByName.get(trimmed) : null;
    if (combo) {
      const limits = comboSeatLimits(combo, combosByName, new Set(), modelOverrides, aliasIndex);
      const caps = {
        contextWindow: Number.isFinite(limits.contextWindow) && limits.contextWindow > 0
          ? limits.contextWindow
          : DEFAULT_CAPABILITIES.contextWindow,
        maxOutput: Number.isFinite(limits.maxOutput) && limits.maxOutput > 0
          ? limits.maxOutput
          : DEFAULT_CAPABILITIES.maxOutput,
      };
      return {
        providerId: null,
        modelId: trimmed,
        caps,
        limit: buildOpenCodeLimit(caps),
        thinkingLevels: null,
      };
    }

    const aliasTarget = modelAliases?.[trimmed];
    if (typeof aliasTarget === "string" && aliasTarget.trim()) {
      return resolveOpenCodeModelEntryMeta(aliasTarget, context, visiting);
    }

    const caps = resolveCapabilitiesWithOverride({
      providerId: null,
      modelId: trimmed,
      catalogProvider: null,
      overrides: modelOverrides,
    });
    const cleanModelId = normalizeOverrideModelId(trimmed) || trimmed;
    const levels = getThinkingLevels(null, cleanModelId);
    return {
      providerId: null,
      modelId: cleanModelId,
      caps,
      limit: buildOpenCodeLimit(caps),
      thinkingLevels: Array.isArray(levels) && levels.length > 0 ? levels : null,
    };
  } finally {
    visiting.delete(trimmed);
  }
}

export async function loadModelResolutionContext() {
  const [providerNodes, connections, combos, modelAliases, modelOverrides] = await Promise.all([
    safeCallMethod(localDb, "getProviderNodes", []),
    safeCallMethod(localDb, "getProviderConnections", []),
    safeCallMethod(localDb, "getCombos", []),
    safeCallMethod(localDb, "getModelAliases", {}),
    safeCallMethod(modelOverridesDb, "getModelOverrides", {}),
  ]);
  const aliasIndex = buildProviderAliasIndex(providerNodes, connections);
  const combosByName = new Map(
    (Array.isArray(combos) ? combos : [])
      .filter((c) => typeof c?.name === "string" && c.name)
      .map((c) => [c.name, c])
  );
  return {
    providerNodes,
    connections,
    combos,
    combosByName,
    modelAliases,
    modelOverrides,
    aliasIndex,
  };
}
