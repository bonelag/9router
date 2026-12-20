import { beforeEach, describe, expect, it, vi } from "vitest";
import { shouldTranslateUserMessages } from "../../open-sse/services/userMessageTranslator.js";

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

describe("handleChatCore user message translation integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockImplementation(async () => ({
      response: new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      url: "https://api.example.com/v1/chat/completions",
      headers: {},
      transformedBody: null,
    }));
  });

  it("translates user messages, keeps assistant & customPromptPairs untouched, logs ⚙ TRANSLATE, and avoids mutating caller body", async () => {
    const cacheMap = new Map();
    const logLines = [];
    const originalCallerBody = {
      model: "openai-compatible-test/gpt-4o",
      stream: false,
      messages: [
        { role: "system", content: "Hệ thống gốc" },
        { role: "user", content: "Xin chào `code.js`" },
        { role: "assistant", content: "Phản hồi tiếng Việt của AI" },
        { role: "user", content: "Hãy tối ưu tốc độ" },
      ],
    };

    const translateImpl = vi.fn(async (text) => ({
      text: `[EN] ${text}`,
      engine: "google_pa",
    }));

    await handleChatCore({
      body: originalCallerBody,
      modelInfo: { provider: "openai-compatible-test", model: "gpt-4o" },
      credentials: {
        accessToken: "test-token",
        apiKey: "test-key",
        providerSpecificData: { baseUrl: "https://api.example.com/v1" },
      },
      log: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        nextTag: () => "tag1",
        tagForSession: () => "sess1",
        fmtThink: () => null,
        line: (tag, sym, msg) => logLines.push({ tag, sym, msg }),
      },
      connectionId: "conn-1",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      pxpipeEnabled: false,
      customPromptEnabled: true,
      customPrompt: "Hệ thống tùy chỉnh",
      customPromptPairs: [
        { user: "Ví dụ tiếng Việt trong cặp mẫu", assistant: "Ok mẫu" },
      ],
      userMessageTranslation: {
        enabled: true,
        settings: { mode: "auto", engine: "google_pa", targetLang: "en" },
        getCachedBatch: async (keys) => {
          const out = new Map();
          for (const k of keys) if (cacheMap.has(k)) out.set(k, cacheMap.get(k));
          return out;
        },
        setCachedBatch: async (entries) => {
          for (const e of entries) cacheMap.set(e.cacheKey, e.translatedText);
        },
        translateImpl,
      },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: originalCallerBody,
        headers: { accept: "application/json", "user-agent": "vitest" },
      },
    });

    const outbound = executeMock.mock.calls.at(-1)[0].body;
    // Both user messages translated, inline code preserved
    const userMsgs = outbound.messages.filter((m) => m.role === "user");
    // One extra user pair comes from customPromptPairs BEFORE actual conversation messages
    expect(userMsgs[0].content).toBe("Ví dụ tiếng Việt trong cặp mẫu");
    expect(userMsgs[1].content).toBe("[EN] Xin chào `code.js`");
    expect(userMsgs[2].content).toBe("[EN] Hãy tối ưu tốc độ");

    // Assistant message preserved
    const assistantMsgs = outbound.messages.filter((m) => m.role === "assistant");
    expect(assistantMsgs.some((m) => m.content === "Phản hồi tiếng Việt của AI")).toBe(true);

    // Caller body never mutated (important for combo fallback)
    expect(originalCallerBody.messages[1].content).toBe("Xin chào `code.js`");
    expect(originalCallerBody.messages[3].content).toBe("Hãy tối ưu tốc độ");

    // Log line contains TRANSLATE stats
    const xfLog = logLines.find((l) => l.sym === "⚙");
    expect(xfLog?.msg).toContain("TRANSLATE:en(");
  });

  it("fails open when translator throws and keeps original text", async () => {
    const body = {
      model: "openai-compatible-test/gpt-4o",
      stream: false,
      messages: [{ role: "user", content: "Vẫn gửi được khi lỗi dịch" }],
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "openai-compatible-test", model: "gpt-4o" },
      credentials: {
        accessToken: "test-token",
        apiKey: "test-key",
        providerSpecificData: { baseUrl: "https://api.example.com/v1" },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      connectionId: "conn-2",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      pxpipeEnabled: false,
      userMessageTranslation: {
        enabled: true,
        settings: { mode: "auto", targetLang: "en" },
        translateImpl: async () => {
          throw new Error("boom");
        },
      },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: { accept: "application/json", "user-agent": "vitest" },
      },
    });

    const outbound = executeMock.mock.calls.at(-1)[0].body;
    expect(outbound.messages[0].content).toBe("Vẫn gửi được khi lỗi dịch");
  });

  it("enforces model override vs custom provider vs built-in provider gating", () => {
    const tr = {
      providerEnabled: {
        "anthropic-compatible-chat-1": true,
        "openai-compatible-chat-1": false,
        claude: true, // Built-in: ignored!
      },
    };
    expect(shouldTranslateUserMessages({ provider: "anthropic-compatible-chat-1", modelOverride: null, translationSettings: tr })).toBe(true);
    expect(shouldTranslateUserMessages({ provider: "anthropic-compatible-chat-1", modelOverride: { translateToEnglish: "off" }, translationSettings: tr })).toBe(false);
    expect(shouldTranslateUserMessages({ provider: "openai-compatible-chat-1", modelOverride: { translateToEnglish: "on" }, translationSettings: tr })).toBe(true);
    expect(shouldTranslateUserMessages({ provider: "claude", modelOverride: null, translationSettings: tr })).toBe(false);
    expect(shouldTranslateUserMessages({ provider: "claude", modelOverride: { translateToEnglish: "on" }, translationSettings: tr })).toBe(true);
  });
});
