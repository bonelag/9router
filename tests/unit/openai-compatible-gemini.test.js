import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveGeminiCompatibleBaseUrl,
  buildGeminiCompatibleUrl,
  buildGeminiCompatibleModelsUrl,
  getTargetFormat,
} from "open-sse/services/provider.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { DEFAULT_SAFETY_SETTINGS } from "open-sse/translator/formats/gemini.js";

describe("OpenAI-compatible Google Gemini API URL normalization", () => {
  it("auto-normalizes bare host, /v1, /v1beta, /v1beta/models, and full endpoint URLs to /v1beta", () => {
    expect(resolveGeminiCompatibleBaseUrl("https://api.example.com")).toBe("https://api.example.com/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://api.example.com/")).toBe("https://api.example.com/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://api.example.com/v1")).toBe("https://api.example.com/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://api.example.com/v1/models")).toBe("https://api.example.com/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://proxy.example.com/google/v1")).toBe("https://proxy.example.com/google/v1beta");
    expect(resolveGeminiCompatibleBaseUrl("https://generativelanguage.googleapis.com/v1beta")).toBe(
      "https://generativelanguage.googleapis.com/v1beta"
    );
    expect(resolveGeminiCompatibleBaseUrl("https://generativelanguage.googleapis.com/v1beta/models")).toBe(
      "https://generativelanguage.googleapis.com/v1beta"
    );
    expect(
      resolveGeminiCompatibleBaseUrl(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
      )
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
  });

  it("builds streaming, non-streaming, and models URLs cleanly", () => {
    expect(buildGeminiCompatibleModelsUrl("https://api.example.com/v1")).toBe("https://api.example.com/v1beta/models");
    expect(buildGeminiCompatibleUrl("https://api.example.com/v1", "gemini-4-neon-high", true)).toBe(
      "https://api.example.com/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse"
    );
    expect(buildGeminiCompatibleUrl("https://api.example.com", "models/gemini-2.5-flash", false)).toBe(
      "https://api.example.com/v1beta/models/gemini-2.5-flash:generateContent"
    );
  });
});

describe("DefaultExecutor Google Gemini Compatible headers and body sanitization", () => {
  const PROVIDER_ID = "openai-compatible-gemini-testnode";

  it("sends x-goog-api-key by default and applies custom headers (e.g. OpenCode UA) last", () => {
    const ex = new DefaultExecutor(PROVIDER_ID);
    const headers = ex.buildHeaders(
      {
        apiKey: "sk-fake-key",
        providerSpecificData: {
          apiType: "gemini",
          baseUrl: "https://api.example.com/v1",
          headersEnabled: true,
          customHeaders: [
            { key: "User-Agent", value: "opencode/1.2.27 ai-sdk/google" },
            { key: "x-opencode-client", value: "cli" },
          ],
        },
      },
      true
    );

    expect(headers["x-goog-api-key"]).toBe("sk-fake-key");
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["user-agent"]).toBe("opencode/1.2.27 ai-sdk/google");
    expect(headers["x-opencode-client"]).toBe("cli");
    expect(headers["Accept"]).toBe("text/event-stream");
  });

  it("strips top-level model, auto-attached OFF safetySettings, and empty generationConfig without mutating caller input", () => {
    const ex = new DefaultExecutor(PROVIDER_ID);
    const raw = {
      model: "gemini-4-neon-high",
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: {},
      safetySettings: DEFAULT_SAFETY_SETTINGS,
    };

    const transformed = ex.transformRequest("gemini-4-neon-high", raw, true, {
      providerSpecificData: { apiType: "gemini", baseUrl: "https://api.example.com/v1" },
    });

    expect(transformed.model).toBeUndefined();
    expect(transformed.safetySettings).toBeUndefined();
    expect(transformed.generationConfig).toBeUndefined();
    expect(raw.model).toBe("gemini-4-neon-high");
    expect(raw.safetySettings).toBe(DEFAULT_SAFETY_SETTINGS);
  });
});

describe("End-to-end handleChatCore and API routes for openai-compatible apiType='gemini'", () => {
  const upstreamCalls = [];
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    upstreamCalls.length = 0;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-compat-gemini-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();

    vi.doMock("../../open-sse/utils/requestLogger.js", () => ({
      createRequestLogger: async () => ({
        logClientRawRequest: vi.fn(),
        logRawRequest: vi.fn(),
        logOpenAIRequest: vi.fn(),
        logTargetRequest: vi.fn(),
        logProviderResponse: vi.fn(),
        logConvertedResponse: vi.fn(),
        logError: vi.fn(),
      }),
    }));

    vi.doMock("@/lib/usageDb.js", () => ({
      trackPendingRequest: vi.fn(() => ({ finish: vi.fn(), touch: vi.fn() })),
      appendRequestLog: vi.fn(async () => {}),
      saveRequestDetail: vi.fn(async () => {}),
      saveRequestUsage: vi.fn(async () => {}),
    }));

    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: vi.fn(async (url, options) => {
        upstreamCalls.push({ url, options });
        if (url.endsWith("/v1beta/models")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-4-neon-high",
                  displayName: "Gemini 4 Neon High",
                  inputTokenLimit: 1000000,
                  outputTokenLimit: 65536,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (url.includes(":streamGenerateContent")) {
          const sse = [
            `data: ${JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ text: "thinking...", thought: true }] } }],
              modelVersion: "gemini-4-neon-high",
              responseId: "resp_stream_1",
            })}\n\n`,
            `data: ${JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ text: "OK_GEMINI_STREAM" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 5, totalTokenCount: 21 },
              modelVersion: "gemini-4-neon-high",
              responseId: "resp_stream_1",
            })}\n\n`,
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8" },
          });
        }

        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "OK_GEMINI_JSON" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
            modelVersion: "gemini-4-neon-high",
            responseId: "resp_json_1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }),
    }));
  });

  afterEach(() => {
    vi.doUnmock("../../open-sse/utils/proxyFetch.js");
    vi.doUnmock("../../open-sse/utils/requestLogger.js");
    vi.doUnmock("@/lib/usageDb.js");
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  const makeLog = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    nextTag: () => "t1",
    tagForSession: () => "s1",
    fmtThink: () => null,
    line: vi.fn(),
    errorLine: vi.fn(),
  });

  it("handles handleChatCore streaming + non-streaming with /v1 -> /v1beta URL, system prompt injection, custom headers, and Vietnamese translation", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const nodeId = "openai-compatible-gemini-unit1";
    const credentials = {
      connectionId: "conn-gem-1",
      apiKey: "sk-unit-gemini",
      providerSpecificData: {
        apiType: "gemini",
        baseUrl: "https://api.example.com/v1",
        headersEnabled: true,
        customHeaders: [
          { key: "User-Agent", value: "opencode/1.2.27 ai-sdk/google" },
          { key: "x-opencode-client", value: "cli" },
        ],
      },
    };
    const modelOverride = {
      customPromptEnabled: true,
      customPrompt: "Always include UNIT_MODEL_PROMPT.",
      translateToEnglish: "on",
    };
    const translationSettings = {
      enabled: true,
      settings: { mode: "manual", engine: "google-web", targetLang: "en", autoFallback: false },
      translateImpl: async (text) => ({ text: text.includes("Xin chào") ? "Hello world" : text, engine: "google_pa" }),
    };

    // 1. Streaming
    const streamRes = await handleChatCore({
      body: {
        model: `gem/${"gemini-4-neon-high"}`,
        stream: true,
        messages: [{ role: "user", content: "Xin chào" }],
      },
      modelInfo: { provider: nodeId, model: "gemini-4-neon-high" },
      credentials,
      log: makeLog(),
      customPromptEnabled: true,
      customPrompt: "GLOBAL_SYS_PROMPT",
      modelOverride,
      userMessageTranslation: translationSettings,
    });

    expect(streamRes.success).toBe(true);
    const streamText = await streamRes.response.text();
    expect(streamText).toContain("OK_GEMINI_STREAM");

    const streamCall = upstreamCalls[0];
    expect(streamCall.url).toBe("https://api.example.com/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse");
    expect(streamCall.options.headers["x-goog-api-key"]).toBe("sk-unit-gemini");
    expect(streamCall.options.headers["user-agent"]).toBe("opencode/1.2.27 ai-sdk/google");
    expect(streamCall.options.headers["x-opencode-client"]).toBe("cli");

    const streamBody = JSON.parse(streamCall.options.body);
    expect(streamBody.model).toBeUndefined();
    expect(streamBody.safetySettings).toBeUndefined();
    expect(streamBody.contents[0].parts[0].text).toBe("Hello world");
    const sysText = (streamBody.systemInstruction?.parts || []).map((p) => p.text).join("\n");
    expect(sysText).toContain("GLOBAL_SYS_PROMPT");
    expect(sysText).toContain("UNIT_MODEL_PROMPT");

    // 2. Non-streaming
    upstreamCalls.length = 0;
    const jsonRes = await handleChatCore({
      body: {
        model: `gem/gemini-4-neon-high`,
        stream: false,
        messages: [{ role: "user", content: "Hello JSON" }],
      },
      modelInfo: { provider: nodeId, model: "gemini-4-neon-high" },
      credentials,
      log: makeLog(),
      modelOverride,
    });

    expect(jsonRes.success).toBe(true);
    const jsonPayload = await jsonRes.response.json();
    expect(jsonPayload.choices?.[0]?.message?.content).toBe("OK_GEMINI_JSON");
    expect(upstreamCalls[0].url).toBe("https://api.example.com/v1beta/models/gemini-4-neon-high:generateContent");
  });

  it("supports provider-nodes CRUD, /v1->/v1beta validation, and Gemini model catalog fetching", async () => {
    const { POST: createNode } = await import("../../src/app/api/provider-nodes/route.js");
    const { PUT: updateNode } = await import("../../src/app/api/provider-nodes/[id]/route.js");
    const { POST: validateNode } = await import("../../src/app/api/provider-nodes/validate/route.js");
    const { GET: listModels } = await import("../../src/app/api/providers/[id]/models/route.js");

    // Create node with apiType: "gemini" and /v1 baseUrl + initial API key
    const createRes = await createNode(
      new Request("http://localhost:20128/api/provider-nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json", host: "localhost:20128" },
        body: JSON.stringify({
          name: "Custom Gemini",
          prefix: "cg",
          type: "openai-compatible",
          apiType: "gemini",
          baseUrl: "https://api.example.com/v1",
          headersEnabled: true,
          customHeaders: [{ key: "User-Agent", value: "opencode/1.2.27" }],
          initialApiKey: "sk-node-gem",
          initialTestStatus: "active",
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.node.id.startsWith("openai-compatible-gemini-")).toBe(true);
    expect(created.node.apiType).toBe("gemini");
    expect(getTargetFormat(created.node.id, { providerSpecificData: created.node })).toBe("gemini");

    // Validate node with apiType: "gemini"
    const valRes = await validateNode(
      new Request("http://localhost:20128/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-node-gem",
          type: "openai-compatible",
          apiType: "gemini",
          headersEnabled: true,
          customHeaders: [{ key: "User-Agent", value: "opencode/1.2.27" }],
        }),
      })
    );
    const valBody = await valRes.json();
    expect(valBody).toEqual({ valid: true, method: "models" });
    expect(upstreamCalls.at(-1).url).toBe("https://api.example.com/v1beta/models");
    expect(upstreamCalls.at(-1).options.headers["x-goog-api-key"]).toBe("sk-node-gem");
    expect(upstreamCalls.at(-1).options.headers["user-agent"]).toBe("opencode/1.2.27");

    // Fetch models on connection & normalize Gemini response format ("models/...")
    const modelsRes = await listModels(
      new Request(`http://localhost:20128/api/providers/${created.connection.id}/models`),
      { params: Promise.resolve({ id: created.connection.id }) }
    );
    expect(modelsRes.status).toBe(200);
    const modelsBody = await modelsRes.json();
    expect(modelsBody.models).toHaveLength(1);
    expect(modelsBody.models[0]).toMatchObject({
      id: "gemini-4-neon-high",
      name: "Gemini 4 Neon High",
      contextLength: 1000000,
    });

    // Update node to responses then back to gemini
    const putRes = await updateNode(
      new Request(`http://localhost:20128/api/provider-nodes/${created.node.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Custom Gemini Updated",
          prefix: "cg",
          apiType: "gemini",
          baseUrl: "https://api.example.com",
          headersEnabled: true,
          customHeaders: [],
        }),
      }),
      { params: Promise.resolve({ id: created.node.id }) }
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.node.apiType).toBe("gemini");
  });
});
