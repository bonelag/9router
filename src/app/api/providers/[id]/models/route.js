import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, FREE_PROVIDERS } from "@/shared/constants/providers";
import { withModelCapabilities, discoverConnectionModels } from "@/lib/modelCatalog/discovery";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { customProviderFetch } from "open-sse/utils/customHeaders.js";
import { buildGeminiCompatibleModelsUrl, resolveOpenAICompatibleApiType } from "open-sse/services/provider.js";

/**
 * Fetch /models for openai-/anthropic-compatible custom nodes.
 * Always applies node custom headers and bypasses Next.js User-Agent override.
 */
async function fetchCompatibleProviderModels(url, baseHeaders, connection) {
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  return customProviderFetch(url, {
    method: "GET",
    headers: baseHeaders,
    providerSpecificData: connection.providerSpecificData,
    proxyOptions: {
      connectionProxyEnabled: proxy.connectionProxyEnabled === true,
      connectionProxyUrl: proxy.connectionProxyUrl || "",
      connectionNoProxy: proxy.connectionNoProxy || "",
      vercelRelayUrl: proxy.vercelRelayUrl || "",
    },
  });
}

async function fetchOpencodeLiveCatalog() {
  const response = await fetch("https://opencode.ai/zen/v1/models", {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "x-opencode-client": "desktop",
      "User-Agent": "opencode/1.18.31",
    },
    cache: "no-store",
  });
  if (!response.ok) {
    return { error: `Failed to fetch models: ${response.status}`, status: response.status };
  }
  const data = await response.json();
  const models = (data?.data || data?.models || [])
    .filter((m) => {
      const id = m.id || m.name || "";
      if (!id || id === "deepseek-v4-flash-free") return false;
      return id.endsWith("-free") || id.includes("-free") || id === "big-pickle";
    })
    .map((m) => ({
      id: m.id || m.name,
      name: m.name || m.id,
      ...m,
    }));
  return { models: withModelCapabilities("opencode", models) };
}

/**
 * GET /POST /api/providers/[id]/models - Get models list from provider
 */
async function listModels({ params }, forceRefresh) {
  try {
    const { id } = await params;
    let connection = await getProviderConnectionById(id);

    if (!connection) {
      if (FREE_PROVIDERS[id]?.noAuth || id === "opencode") {
        connection = {
          id: "noauth",
          provider: id,
          isActive: true,
        };
      } else {
        return NextResponse.json({ error: "Connection not found" }, { status: 404 });
      }
    }

    if (connection.isActive === false) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const isGemini = resolveOpenAICompatibleApiType(connection.provider, connection) === "gemini";
      const url = isGemini
        ? buildGeminiCompatibleModelsUrl(baseUrl)
        : `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetchCompatibleProviderModels(url, {
        "Content-Type": "application/json",
        ...(isGemini
          ? { "x-goog-api-key": connection.apiKey }
          : { "Authorization": `Bearer ${connection.apiKey}` }),
      }, connection);

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const rawModels = data.models || data.data || [];
      const models = isGemini
        ? rawModels
            .map((m) => {
              const rawId = typeof m?.id === "string" && m.id
                ? m.id
                : (typeof m?.name === "string" ? m.name.replace(/^models\//i, "") : "");
              if (!rawId) return null;
              return {
                ...m,
                id: rawId,
                name: m.displayName || m.name || rawId,
                ...(Number.isFinite(m.inputTokenLimit) ? { contextLength: m.inputTokenLimit } : {}),
                ...(Number.isFinite(m.outputTokenLimit) ? { maxOutputTokens: m.outputTokenLimit } : {}),
              };
            })
            .filter(Boolean)
        : (data.data || data.models || []);

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models),
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetchCompatibleProviderModels(url, {
        "Content-Type": "application/json",
        "x-api-key": connection.apiKey,
        "anthropic-version": "2023-06-01",
        "Authorization": `Bearer ${connection.apiKey}`,
      }, connection);

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models),
      });
    }

    if (connection.provider === "opencode") {
      const result = await fetchOpencodeLiveCatalog();
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 502 });
      }
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: result.models,
      });
    }

    const result = await discoverConnectionModels(connection);
    if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
    const { provider } = connection;
    const prefix = ["nous", "qoder", "qoder-cn"].includes(provider);
    return NextResponse.json({
      provider,
      connectionId: id,
      models: prefix ? result.models.map((model) => ({ ...model, id: `${provider}/${model.id}` })) : result.models,
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(context, false);
}

export function POST(request, context) {
  return listModels(context, true);
}
