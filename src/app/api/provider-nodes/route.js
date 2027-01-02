import { NextResponse } from "next/server";
import { createProviderConnection, createProviderNode, getProviderNodes } from "@/models";
import { toProviderConnectionResponse } from "@/lib/providerConnectionResponse";
import { isLocalhostDashboardRequest } from "@/lib/auth/localRequest";
import { OPENAI_COMPATIBLE_PREFIX, ANTHROPIC_COMPATIBLE_PREFIX, CUSTOM_EMBEDDING_PREFIX } from "@/shared/constants/providers";
import { GEMINI_COMPAT_BASE } from "open-sse/providers/shared.js";
import { generateId } from "@/shared/utils";

export const dynamic = "force-dynamic";

const OPENAI_COMPATIBLE_DEFAULTS = {
  baseUrl: "https://api.openai.com/v1",
};

const ANTHROPIC_COMPATIBLE_DEFAULTS = {
  baseUrl: "https://api.anthropic.com/v1",
};

const CUSTOM_EMBEDDING_DEFAULTS = {
  baseUrl: "https://api.openai.com/v1",
};

// GET /api/provider-nodes - List all provider nodes
export async function GET() {
  try {
    const nodes = await getProviderNodes();
    return NextResponse.json({ nodes });
  } catch (error) {
    console.log("Error fetching provider nodes:", error);
    return NextResponse.json({ error: "Failed to fetch provider nodes" }, { status: 500 });
  }
}

async function createInitialConnection(
  request,
  node,
  { initialApiKey, initialConnectionName, initialDefaultModel, initialTestStatus }
) {
  const apiKey = typeof initialApiKey === "string" ? initialApiKey.trim() : "";
  if (!apiKey) return null;

  const providerSpecificData = {
    prefix: node.prefix,
    ...(node.apiType ? { apiType: node.apiType } : {}),
    baseUrl: node.baseUrl,
    nodeName: node.name,
    headersEnabled: node.headersEnabled === true,
    customHeaders: Array.isArray(node.customHeaders) ? node.customHeaders : [],
  };

  const created = await createProviderConnection({
    provider: node.id,
    authType: "apikey",
    name: (typeof initialConnectionName === "string" && initialConnectionName.trim()) || `${node.name} 1`,
    apiKey,
    priority: 1,
    globalPriority: null,
    defaultModel: typeof initialDefaultModel === "string" && initialDefaultModel.trim()
      ? initialDefaultModel.trim()
      : null,
    providerSpecificData,
    isActive: true,
    testStatus: initialTestStatus === "active" ? "active" : "unknown",
  });

  return toProviderConnectionResponse(created, {
    includeCustomApiKey: isLocalhostDashboardRequest(request),
  });
}

// POST /api/provider-nodes - Create provider node
export async function POST(request) {
  try {
    const body = await request.json();
    const {
      name,
      prefix,
      apiType,
      baseUrl,
      type,
      headersEnabled,
      customHeaders,
      initialApiKey,
      initialConnectionName,
      initialDefaultModel,
      initialTestStatus,
    } = body;

    if (!name?.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (!prefix?.trim()) {
      return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    }

    // Determine type
    const nodeType = type || "openai-compatible";
    let node = null;

    if (nodeType === "openai-compatible") {
      if (!apiType || !["chat", "responses", "gemini"].includes(apiType)) {
        return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
      }

      const defaultBaseUrl =
        apiType === "gemini" ? GEMINI_COMPAT_BASE : OPENAI_COMPATIBLE_DEFAULTS.baseUrl;

      node = await createProviderNode({
        id: `${OPENAI_COMPATIBLE_PREFIX}${apiType}-${generateId()}`,
        type: "openai-compatible",
        prefix: prefix.trim(),
        apiType,
        baseUrl: (baseUrl || defaultBaseUrl).trim(),
        name: name.trim(),
        headersEnabled: headersEnabled === true,
        customHeaders: Array.isArray(customHeaders) ? customHeaders : [],
      });
    } else if (nodeType === "custom-embedding") {
      // Strip trailing slash and /embeddings if user pasted full endpoint
      let sanitizedBaseUrl = (baseUrl || CUSTOM_EMBEDDING_DEFAULTS.baseUrl).trim().replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      }

      node = await createProviderNode({
        id: `${CUSTOM_EMBEDDING_PREFIX}${generateId()}`,
        type: "custom-embedding",
        prefix: prefix.trim(),
        baseUrl: sanitizedBaseUrl,
        name: name.trim(),
      });
    } else if (nodeType === "anthropic-compatible") {
      // Sanitize Base URL: remove trailing slash, and remove trailing /messages if user added it
      // This prevents double-appending /messages at runtime
      let sanitizedBaseUrl = (baseUrl || ANTHROPIC_COMPATIBLE_DEFAULTS.baseUrl).trim().replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9); // remove /messages
      }

      node = await createProviderNode({
        id: `${ANTHROPIC_COMPATIBLE_PREFIX}${generateId()}`,
        type: "anthropic-compatible",
        prefix: prefix.trim(),
        baseUrl: sanitizedBaseUrl,
        name: name.trim(),
        headersEnabled: headersEnabled === true,
        customHeaders: Array.isArray(customHeaders) ? customHeaders : [],
      });
    } else {
      return NextResponse.json({ error: "Invalid provider node type" }, { status: 400 });
    }

    const connection = await createInitialConnection(request, node, {
      initialApiKey,
      initialConnectionName,
      initialDefaultModel,
      initialTestStatus,
    });

    return NextResponse.json({ node, ...(connection ? { connection } : {}) }, { status: 201 });
  } catch (error) {
    console.log("Error creating provider node:", error);
    return NextResponse.json({ error: "Failed to create provider node" }, { status: 500 });
  }
}
