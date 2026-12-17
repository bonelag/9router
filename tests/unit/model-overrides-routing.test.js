import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

async function runOpenAIRequest({
  model = "gpt-5.2",
  provider = "openai",
  modelOverride,
  providerThinking,
  reasoningEffort,
} = {}) {
  const body = {
    model,
    messages: [{ role: "user", content: "hi" }],
    stream: false,
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
  };

  await handleChatCore({
    body,
    modelInfo: { provider, model },
    modelOverride,
    providerThinking,
    credentials: { accessToken: "test-token", apiKey: "test-key", providerSpecificData: { baseUrl: "https://api.example.com" } },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    connectionId: "test-connection",
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    pxpipeEnabled: false,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json", "user-agent": "vitest" },
    },
  });

  return executeMock.mock.calls.at(-1)[0].body;
}

describe("effort precedence: client > model override > provider thinking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockImplementation(async () => ({
      response: new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      transformedBody: null,
    }));
  });

  it("client reasoning_effort wins over both model override and provider thinking", async () => {
    const low = await runOpenAIRequest({
      reasoningEffort: "low",
      modelOverride: { effort: "high" },
      providerThinking: { mode: "max" },
    });
    expect(low.reasoning_effort).toBe("low");

    const none = await runOpenAIRequest({
      reasoningEffort: "none",
      modelOverride: { effort: "high" },
      providerThinking: { mode: "max" },
    });
    expect(none.reasoning_effort).toBe("none");
  });

  it("client model suffix wins over both model override and provider thinking", async () => {
    const body = await runOpenAIRequest({
      model: "gpt-5.2(low)",
      modelOverride: { effort: "high" },
      providerThinking: { mode: "max" },
    });
    expect(body.reasoning_effort).toBe("low");
  });

  it("per-model effort override wins over provider thinking when client omits effort", async () => {
    const high = await runOpenAIRequest({
      modelOverride: { effort: "high" },
      providerThinking: { mode: "low" },
    });
    expect(high.reasoning_effort).toBe("high");

    const none = await runOpenAIRequest({
      modelOverride: { effort: "none" },
      providerThinking: { mode: "high" },
    });
    expect(none.reasoning_effort).toBe("none");
  });

  it("provider-level thinking applies when both client and per-model effort are omitted", async () => {
    const medium = await runOpenAIRequest({
      modelOverride: null,
      providerThinking: { mode: "medium" },
    });
    expect(medium.reasoning_effort).toBe("medium");

    const off = await runOpenAIRequest({
      modelOverride: null,
      providerThinking: { mode: "off" },
    });
    expect(off.reasoning_effort).toBe("none");
  });

  it("keeps minimax-m4 reasoning_effort on openai-compatible nodes instead of collapsing to thinking.adaptive", async () => {
    const body = await runOpenAIRequest({
      model: "minimax-m4",
      provider: "openai-compatible-chat-test",
      reasoningEffort: "low",
      modelOverride: { effort: "high" },
      providerThinking: { mode: "max" },
    });
    expect(body.reasoning_effort).toBe("low");
    expect(body.thinking).toBeUndefined();
  });
});

describe("per-model custom system prompt override", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({ id: "msg_1", type: "message", content: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      url: "https://api.example.com/v1/messages",
      headers: {},
      transformedBody: null,
    });
  });

  it("injects directly into Claude system field when enabled for that model", async () => {
    const body = {
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      system: "base system",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "anthropic-compatible-chat-1", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017" },
      modelOverride: { customPromptEnabled: true, customPrompt: "MODEL_ONLY_SYSTEM" },
      credentials: { apiKey: "test-key", providerSpecificData: { baseUrl: "https://api.example.com" } },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      connectionId: "test-connection",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      customPromptEnabled: false,
      customPrompt: "",
      pxpipeEnabled: false,
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { accept: "application/json", "user-agent": "claude-code/2.1.0" },
      },
      sourceFormatOverride: "claude",
    });

    const sent = executeMock.mock.calls.at(-1)[0].body;
    expect(sent.system).toBe("base system\n\nMODEL_ONLY_SYSTEM");
    expect(body.system).toBe("base system");
  });

  it("creates Claude system field when absent", async () => {
    const body = {
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "anthropic-compatible-chat-1", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017" },
      modelOverride: { customPromptEnabled: true, customPrompt: "CREATED_PROMPT" },
      credentials: { apiKey: "test-key", providerSpecificData: { baseUrl: "https://api.example.com" } },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      connectionId: "test-connection",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      pxpipeEnabled: false,
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { accept: "application/json", "user-agent": "claude-code/2.1.0" },
      },
      sourceFormatOverride: "claude",
    });

    const sent = executeMock.mock.calls.at(-1)[0].body;
    expect(sent.system).toBe("CREATED_PROMPT");
    expect(body.system).toBeUndefined();
  });

  it("isolates shared Claude system array across passthrough fallback calls", async () => {
    const sharedSystem = [{ type: "text", text: "shared" }];
    const body = {
      model: "claude-sonnet-4-6",
      system: sharedSystem,
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "anthropic", model: "claude-sonnet-4-6" },
      modelOverride: { customPromptEnabled: true, customPrompt: "FIRST_MODEL_PROMPT" },
      credentials: { apiKey: "test-key", providerSpecificData: {} },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      connectionId: "test-connection",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      pxpipeEnabled: false,
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { accept: "application/json", "user-agent": "claude-code/2.1.0" },
      },
      sourceFormatOverride: "claude",
    });

    const sent = executeMock.mock.calls.at(-1)[0].body;
    expect(sent.system).toMatchObject([
      { type: "text", text: "shared" },
      { type: "text", text: "FIRST_MODEL_PROMPT" },
    ]);
    expect(sharedSystem).toEqual([{ type: "text", text: "shared" }]);
  });

  it("does not inject when toggle is off even if prompt text is saved", async () => {
    const body = await runOpenAIRequest({
      modelOverride: { customPromptEnabled: false, customPrompt: "SHOULD_NOT_INJECT" },
    });
    expect(body.messages.some((m) => m.role === "system")).toBe(false);
  });

  it("injects into OpenAI system message when enabled", async () => {
    const body = await runOpenAIRequest({
      modelOverride: { customPromptEnabled: true, customPrompt: "OPENAI_MODEL_PROMPT" },
    });
    expect(body.messages[0]).toEqual({ role: "system", content: "OPENAI_MODEL_PROMPT" });
  });
});
