import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
  resolveProviderId,
} from "@/shared/constants/providers";
import * as localDb from "@/lib/localDb";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases, getSettings } from "@/lib/localDb";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider, selectCatalogAccount, supportsLiveCatalog } from "@/shared/utils/selectableModels";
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
  shouldSuppressLiveCatalog,
} from "@/lib/modelVisibility";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { customProviderFetch } from "open-sse/utils/customHeaders.js";
import { adaptModelsResponse } from "./clientAdapters.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {}
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Alias map lives in @/lib/modelLimits so /v1/models and opencode-settings agree.

const OPENCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENCODE_ERROR_TTL_MS = 30 * 1000;
const OPENCODE_FETCH_TIMEOUT_MS = 4000;
let opencodeModelsCache = { result: null, expiresAt: 0 };
let opencodeModelsInflight = null;

export function resetOpencodeModelsCache() {
  opencodeModelsCache = { result: null, expiresAt: 0 };
  opencodeModelsInflight = null;
}

async function fetchOpencodeLiveModels() {
  const now = Date.now();
  if (opencodeModelsCache.expiresAt > now) {
    return opencodeModelsCache.result;
  }
  if (opencodeModelsInflight) return opencodeModelsInflight;

  opencodeModelsInflight = (async () => {
    try {
      const res = await fetch("https://opencode.ai/zen/v1/models", {
        headers: { "x-opencode-client": "desktop" },
        cache: "no-store",
        signal: AbortSignal.timeout(OPENCODE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
        return opencodeModelsCache.result;
      }
      const data = await res.json();
      const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      const KNOWN_FREE = new Set(["big-pickle"]);
      const DEAD = new Set(["deepseek-v4-flash-free"]);
      const models = raw
        .filter((m) => {
          const id = m?.id || m?.name;
          if (typeof id !== "string") return false;
          return id.endsWith("-free") || KNOWN_FREE.has(id);
        })
        .filter((m) => !DEAD.has(m?.id || m?.name))
        .map((m) => {
          const id = m.id || m.name;
          const caps = {};
          if (m.limit?.context) caps.contextWindow = m.limit.context;
          if (m.limit?.output) caps.maxOutput = m.limit.output;
          if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
          if (m.capabilities?.tools?.supported) caps.tools = true;
          return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
        });
      const result = models.length ? { models } : null;
      opencodeModelsCache = { result, expiresAt: Date.now() + OPENCODE_CACHE_TTL_MS };
      return result;
    } catch {
      opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
      return opencodeModelsCache.result;
    } finally {
      opencodeModelsInflight = null;
    }
  })();

  return opencodeModelsInflight;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const codeBuddyLiveResolver = (providerId) => async (conn) => {
  installCodeBuddyMetadataSource();
  const result = await resolveCodeBuddyModels(conn, providerId, {
    log: console,
    onCredentialsRefreshed: async (refreshed) => {
      await updateProviderCredentials(conn.id, {
        ...refreshed,
        existingProviderSpecificData: conn.providerSpecificData || {},
      });
    },
  });
  return result?.models?.length ? { models: result.models } : null;
};

const LIVE_MODEL_RESOLVERS = {
  "codebuddy-cn": codeBuddyLiveResolver("codebuddy-cn"),
  "codebuddy-intl": codeBuddyLiveResolver("codebuddy-intl"),
  minimax: (conn) => resolveMiniMaxModels(conn),
  opencode: () => fetchOpencodeLiveModels(),
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // CommandCode's catalog is public and account-independent, so no per-connection
  // credentials are needed — the connection only has to exist and be active.
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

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

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    // Always apply node custom headers; bypass Next.js UA override
    const response = await customProviderFetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      providerSpecificData: connection.providerSpecificData,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Nested-combo seat limits are resolved in @/lib/modelLimits.

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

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

  let savedModels = {};
  try {
    const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
    for (const entry of catalogs.values()) {
      if (entry.routable?.length) {
        const visible = new Set(entry.models.map((m) => m.id));
        for (const id of entry.routable) {
          if (!visible.has(id)) entry.models.push({ id });
        }
      }
    }
    savedModels = catalogModelsByProvider(catalogs);
  } catch (error) {
    console.warn("[models] Failed to load saved catalogs", error.name);
  }

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed in /v1/models
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !provider?.hidden && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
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
      // Any seat can serve the request, so the only window a combo can promise is
      // its smallest. Combo entries were the only models on this endpoint that
      // published no limits at all, which leaves a client to guess from the name —
      // and it guesses high (see the snake_case note on the per-provider path).
      const { contextWindow, maxOutput } = comboSeatLimits(combo, combosByName, new Set(), modelOverrides, aliasIndex);
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
    }
    models.push(entry);
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = BUILTIN_ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      const providerKeys = collectProviderKeys(providerId, [alias]);
      if (hasProviderWildcard(disabledByAlias, providerKeys) || hasProviderWildcard(deletedByAlias, providerKeys)) {
        continue;
      }
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
          capabilities: applyContextWindowOverride(
            getCapabilitiesForModel(providerId, model.id),
            overrideFor([providerId, alias], model.id)
          ),
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;
      const providerKeys = collectProviderKeys(providerAlias);
      if (isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, modelId)) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, provider] of Object.entries(AI_PROVIDERS)) {
      if (provider.noAuth && !provider.hidden && !activeConnectionByProvider.has(providerId)) {
        activeConnectionByProvider.set(providerId, {
          id: "noauth",
          provider: providerId,
          isActive: true,
        });
      }
    }

    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || aliasIndex.providerIdToPrefix[providerId]
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      const providerKeys = collectProviderKeys(providerId, [staticAlias, outputAlias]);
      if (
        hasProviderWildcard(disabledByAlias, providerKeys) ||
        hasProviderWildcard(deletedByAlias, providerKeys)
      ) {
        continue;
      }

      const providerModels = getRegistryProviderModels(providerId, outputAlias);
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider = isCompatibleProviderId(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveCapabilitiesById = new Map();
      let liveById = new Map();

      const suppressLive = shouldSuppressLiveCatalog({
        providerModels,
        customModelIds,
        aliasModelIds,
        disabledByAlias,
        deletedByAlias,
        providerKeys,
        isNoAuth: conn?.id === "noauth",
      });

      let rawModelIds = suppressLive
        ? []
        : hasExplicitEnabledModels
          ? Array.from(
              new Set(
                enabledModels.filter(
                  (modelId) => typeof modelId === "string" && modelId.trim() !== "",
                ),
              ),
            )
          : providerModels.map((model) => model.id);

      if (!suppressLive && isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch) {
        const account = selectCatalogAccount(connections.filter((c) =>
          c.provider === providerId && c.apiKey && c.providerSpecificData?.baseUrl
        ));
        rawModelIds = await fetchCompatibleModelIds(account);
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure, fall back to
      // whatever rawModelIds already holds.
      // The scheduler owns initial discovery and retries for active accounts.
      const scheduled = globalThis.__routerModelSync && supportsLiveCatalog(conn);
      const liveResolver = scheduled ? null : LIVE_MODEL_RESOLVERS[providerId];
      const saved = savedModels[providerId];
      if (!suppressLive && (saved?.length || liveResolver) && !hasExplicitEnabledModels) {
        try {
          const live = saved?.length ? { models: saved } : await liveResolver(conn);
          if (live?.models?.length) {
            rawModelIds = live.models.map((m) => m.id);
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => {
                  // Live catalogs often omit `type`. Keep a known non-LLM
                  // static classification (e.g. oc/jev-1.13-free is
                  // systemone-only) instead of treating every live id as chat.
                  const staticKind = staticModelKindById.get(m.id);
                  return [m.id, staticKind && staticKind !== LLM_KIND ? staticKind : modelKind(m)];
                })
            );
            liveCapabilitiesById = new Map(
              live.models
                .filter((m) => m?.id && m.capabilities)
                .map((m) => [m.id, m.capabilities])
            );
            liveById = new Map(live.models.map((m) => [m.id, m]));
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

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
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isModelSuppressed(disabledByAlias, deletedByAlias, providerKeys, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const liveModel = liveById.get(modelId);
        const liveCaps = Array.isArray(liveModel?.capabilities)
          ? null
          : (liveModel?.capabilities || liveCapabilitiesById.get(modelId));
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        const contextOverride = overrideFor([providerId, staticAlias, outputAlias], modelId);
        let staticCaps = null;
        if (!liveCaps && !serviceCaps && kind === LLM_KIND) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
        }
        const baseCaps = liveCaps || serviceCaps || staticCaps;
        const enrichedCaps = baseCaps && liveModel && kind === LLM_KIND
          ? {
              ...baseCaps,
              ...(Number.isFinite(liveModel.contextLength) && { contextWindow: liveModel.contextLength }),
              ...(Number.isFinite(liveModel.maxOutputTokens) && { maxOutput: liveModel.maxOutputTokens }),
              ...(typeof liveModel.isVL === "boolean" && { vision: liveModel.isVL }),
              ...(typeof liveModel.isReasoning === "boolean" && { reasoning: liveModel.isReasoning }),
            }
          : baseCaps;
        const caps = applyContextWindowOverride(enrichedCaps, contextOverride);
        if (caps) model.capabilities = caps;
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = Number.isFinite(contextOverride?.contextWindow)
            ? contextOverride.contextWindow
            : caps?.contextWindow;
          let maxOutput = caps?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
            staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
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
  }

  try {
    const settings = await getSettings();
    if (settings.codexModelMapping && typeof settings.codexModelMapping === "object") {
      for (const codexModelId of Object.keys(settings.codexModelMapping)) {
        if (codexModelId && kindFilter.includes(LLM_KIND)) {
          models.push({
            id: codexModelId,
            object: "model",
            owned_by: "codex",
          });
        }
      }
    }
  } catch {}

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
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const rawData = await buildModelsList([LLM_KIND], { skipDynamicFetch });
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
