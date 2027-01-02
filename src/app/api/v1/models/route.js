import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  AI_PROVIDERS,
  getProviderAlias,
  resolveProviderId,
} from "@/shared/constants/providers";
import * as localDb from "@/lib/localDb";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import {
  BUILTIN_ALIAS_TO_PROVIDER_ID,
  applyContextWindowOverride,
  buildProviderAliasIndex,
  comboSeatCapabilities,
  comboSeatLimits,
  getOverrideEntry,
  isCompatibleProviderId,
  safeCallMethod,
} from "@/lib/modelLimits";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getDeletedModels } from "@/lib/deletedModelsDb";
import { getModelOverrides } from "@/lib/modelOverridesDb";
import {
  collectProviderKeys,
  hasProviderWildcard,
  isModelSuppressed,
} from "@/lib/modelVisibility";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { adaptModelsResponse } from "./clientAdapters.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Alias map lives in @/lib/modelLimits so /v1/models and opencode-settings agree.

export function resetOpencodeModelsCache() {}

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  // Decision models (e.g. oc/jev-1.13-free) only speak /v1/systemone. Listing
  // them as LLMs makes clients pick them for chat, where the upstream rejects
  // the protocol with 400 ModelProtocolUnsupported.
  systemone: "systemone",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// Chat models flagged `imageGen` in the registry also serve /v1/images/generations.
function isListedAsImage(model, kindFilter) {
  return model?.imageGen === true && kindFilter.includes("image");
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

export function getRegistryProviderModels(providerId, outputAlias) {
  if (PROVIDER_MODELS[providerId]?.length) return PROVIDER_MODELS[providerId];
  const staticAlias = PROVIDER_ID_TO_ALIAS[providerId];
  if (staticAlias && PROVIDER_MODELS[staticAlias]?.length) return PROVIDER_MODELS[staticAlias];
  if (outputAlias) {
    if (PROVIDER_MODELS[outputAlias]?.length) return PROVIDER_MODELS[outputAlias];
    const resolvedId = resolveProviderId(outputAlias);
    if (resolvedId && PROVIDER_MODELS[resolvedId]?.length) return PROVIDER_MODELS[resolvedId];
    const resolvedAlias = PROVIDER_ID_TO_ALIAS[resolvedId];
    if (resolvedAlias && PROVIDER_MODELS[resolvedAlias]?.length) return PROVIDER_MODELS[resolvedAlias];
  }
  return [];
}

function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

/**
 * Build OpenAI-format models list strictly from Dashboard state filtered by service kinds.
 * Never auto-fetches upstream model lists, never injects background catalogs, and never
 * exposes unconnected/deactivated providers.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, _options = {}) {
  let allConnections = [];
  try {
    allConnections = await getProviderConnections();
  } catch (e) {
    console.log("Could not fetch providers, returning empty provider list", e?.message);
  }
  const connections = Array.isArray(allConnections)
    ? allConnections.filter((c) => c && c.isActive !== false)
    : [];
  const deactivatedProviders = getDeactivatedProviderIds(allConnections);

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  let deletedByAlias = {};
  try {
    deletedByAlias = await getDeletedModels();
  } catch (e) {
    console.log("Could not fetch deleted models");
  }
  let modelOverrides = {};
  try {
    modelOverrides = await getModelOverrides();
  } catch (e) {
    console.log("Could not fetch model overrides");
  }
  const providerNodes = await safeCallMethod(localDb, "getProviderNodes", []);
  const aliasIndex = buildProviderAliasIndex(providerNodes, connections);
  const overrideFor = (providerKeys, modelId) => getOverrideEntry(modelOverrides, providerKeys, modelId);

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include non-hidden, non-deactivated no-auth free providers (e.g. opencode, searxng)
  for (const [providerId, provider] of Object.entries(AI_PROVIDERS || {})) {
    if (
      provider?.noAuth &&
      !provider?.hidden &&
      !deactivatedProviders.has(providerId) &&
      !activeConnectionByProvider.has(providerId)
    ) {
      activeConnectionByProvider.set(providerId, {
        id: "noauth",
        provider: providerId,
        isActive: true,
      });
    }
  }

  const models = [];
  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );

  // Lookup map so aggregateComboCapabilities can recursively resolve nested combos
  const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const comboCaps = aggregateComboCapabilities(combo.models, comboByName, (seat) => comboSeatCapabilities(seat, modelOverrides, aliasIndex));
      if (comboCaps) entry.capabilities = comboCaps;
      const { contextWindow, maxOutput } = comboSeatLimits(combo, combosByName, new Set(), modelOverrides, aliasIndex);
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
    }
    models.push(entry);
  }

  for (const [providerId, conn] of activeConnectionByProvider.entries()) {
    if (!providerMatchesKinds(providerId, kindFilter)) continue;

    const isCompatibleProvider = isCompatibleProviderId(providerId);
    const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
    const outputAlias = (
      conn?.providerSpecificData?.prefix
      || aliasIndex.providerIdToPrefix[providerId]
      || getProviderAlias(providerId)
      || staticAlias
    ).trim();
    const providerKeys = isCompatibleProvider
      ? Array.from(new Set([providerId, outputAlias].filter(Boolean)))
      : collectProviderKeys(providerId, [staticAlias, outputAlias]);
    if (
      hasProviderWildcard(disabledByAlias, providerKeys) ||
      hasProviderWildcard(deletedByAlias, providerKeys)
    ) {
      continue;
    }

    const providerModels = isCompatibleProvider ? [] : getRegistryProviderModels(providerId, outputAlias);
    let enabledModels = conn?.providerSpecificData?.enabledModels;
    if (providerId === "azure") {
      const pooledModels = connections.filter((connection) => connection.provider === providerId)
        .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
      enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
    }
    const hasExplicitEnabledModels =
      Array.isArray(enabledModels) && enabledModels.length > 0;
    const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

    const matchesProviderStorage = (alias) => {
      if (isCompatibleProvider) {
        return alias === providerId || (!BUILTIN_ALIAS_TO_PROVIDER_ID[outputAlias] && alias === outputAlias);
      }
      return alias === staticAlias || alias === outputAlias || alias === providerId;
    };

    const customModelKindById = new Map();
    const customModelIds = customModels
      .filter((m) => {
        if (!m?.id) return false;
        const kind = getModelKind(m) || LLM_KIND;
        // imageToText custom models are vision-capable chat models: expose them
        // both in the default LLM list and in /v1/models/image-to-text.
        if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
        return matchesProviderStorage(m.providerAlias);
      })
      .map((m) => {
        const modelId = String(m.id).trim();
        if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
        return modelId;
      })
      .filter((modelId) => modelId !== "");

    const extractAliasModelId = (fullModel) => {
      if (typeof fullModel !== "string" || !fullModel.includes("/")) return null;
      if (fullModel.startsWith(`${providerId}/`)) {
        return fullModel.slice(providerId.length + 1);
      }
      if (isCompatibleProvider) {
        if (!BUILTIN_ALIAS_TO_PROVIDER_ID[outputAlias] && fullModel.startsWith(`${outputAlias}/`)) {
          return fullModel.slice(outputAlias.length + 1);
        }
        return null;
      }
      if (fullModel.startsWith(`${outputAlias}/`)) {
        return fullModel.slice(outputAlias.length + 1);
      }
      if (fullModel.startsWith(`${staticAlias}/`)) {
        return fullModel.slice(staticAlias.length + 1);
      }
      return null;
    };

    const aliasModelIds = Object.values(modelAliases || {})
      .map(extractAliasModelId)
      .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

    const staticModelKindById = new Map(
      providerModels.map((m) => [m.id, modelKind(m)])
    );

    const rawModelIds = hasExplicitEnabledModels
      ? Array.from(
          new Set(
            enabledModels.filter(
              (modelId) => typeof modelId === "string" && modelId.trim() !== "",
            ),
          ),
        )
      : providerModels.map((model) => model.id);

    const modelIds = rawModelIds
      .map((modelId) => {
        if (modelId.startsWith(`${outputAlias}/`)) {
          return modelId.slice(outputAlias.length + 1);
        }
        if (modelId.startsWith(`${staticAlias}/`)) {
          return modelId.slice(staticAlias.length + 1);
        }
        if (modelId.startsWith(`${providerId}/`)) {
          return modelId.slice(providerId.length + 1);
        }
        return modelId;
      })
      .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

    const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

    for (const modelId of mergedModelIds) {
      const customKind = customModelKindById.get(modelId);
      const staticKind = staticModelKindById.get(modelId);
      const kind = (staticKind && staticKind !== LLM_KIND)
        ? staticKind
        : (customKind || staticKind || inferKindFromUnknownModelId(modelId));
      const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
      if (!kindFilter.includes(kind) && !allowAsLlm) continue;
      if (isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, modelId)) continue;

      const model = {
        id: `${outputAlias}/${modelId}`,
        object: "model",
        owned_by: outputAlias,
      };
      const serviceCaps = capabilitiesFromServiceKind(customKind);
      const contextOverride = overrideFor([providerId, staticAlias, outputAlias], modelId);
      let staticCaps = null;
      if (!serviceCaps && kind === LLM_KIND) {
        staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
      }
      const baseCaps = serviceCaps || staticCaps;
      const caps = applyContextWindowOverride(baseCaps, contextOverride);
      if (caps) model.capabilities = caps;
      if (kind === LLM_KIND || allowAsLlm) {
        let contextWindow = Number.isFinite(contextOverride?.contextWindow)
          ? contextOverride.contextWindow
          : caps?.contextWindow;
        let maxOutput = caps?.maxOutput;
        if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
          if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
          if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
        }
        if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
        if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
        const thinkingLevels = getThinkingLevels(providerId, modelId, staticCaps);
        if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
      }
      models.push(model);
    }

    // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
    const providerInfo = AI_PROVIDERS[providerId];
    if (
      kindFilter.includes("webSearch") &&
      providerInfo?.searchConfig &&
      !isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, "search")
    ) {
      models.push({
        id: `${outputAlias}/search`,
        object: "model",
        kind: "webSearch",
        owned_by: outputAlias,
      });
    }
    if (
      kindFilter.includes("webFetch") &&
      providerInfo?.fetchConfig &&
      !isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, "fetch")
    ) {
      models.push({
        id: `${outputAlias}/fetch`,
        object: "model",
        kind: "webFetch",
        owned_by: outputAlias,
      });
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    const rawData = await buildModelsList([LLM_KIND]);
    const data = await filterModelsListForKey(
      await getKeyAccessContext(request),
      rawData
    );
    const payload = adaptModelsResponse(data, request);
    return Response.json(payload, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
