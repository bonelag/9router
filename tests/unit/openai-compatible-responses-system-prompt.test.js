import { describe, it, expect, vi, beforeEach } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";

const executeMock = vi.fn();

vi.mock("../../open-sse/executors/index.js", async () => {
  const actual = await vi.importActual("../../open-sse/executors/index.js");
  return {
    ...actual,
    getExecutor: (provider) => {
      if (provider.startsWith("openai-compatible-")) {
        const real = new DefaultExecutor(provider);
        return {
          provider,
          config: real.config,
          noAuth: false,
          execute: async ({ model, body, stream, credentials }) => {
            const transformedBody = real.transformRequest(model, body, stream, credentials);
            executeMock({ model, body: transformedBody, credentials });
            return {
              response: new Response(JSON.stringify({ id: "resp_1", output: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
              url: "https://agentrouter.org/v1/responses",
              headers: {},
              transformedBody,
              responseFormat: "openai-responses",
            };
          },
          parseError: (res, text) => ({ status: res.status, message: text }),
        };
      }
      return actual.getExecutor(provider);
    },
  };
});

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

describe("openai-compatible responses system prompt delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("moves top-level instructions into input[0] system message for third-party responses gateways without mutating input", () => {
    const providerId = "openai-compatible-chat-985e558c-83f2-468b-a4f4-30a1c2ccc119";
    const exec = new DefaultExecutor(providerId);
    const originalBody = {
      model: "deepseek-v4.1-flash",
      instructions: 'Always say "Jarvis Here" before every response.',
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ],
      stream: true,
      store: false,
    };

    const transformed = exec.transformRequest("deepseek-v4.1-flash", originalBody, true, {
      apiKey: "sk-test",
      providerSpecificData: { apiType: "responses", baseUrl: "https://agentrouter.org/v1" },
    });

    expect(transformed.instructions).toBeUndefined();
    expect(transformed.input).toEqual([
      {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text: 'Always say "Jarvis Here" before every response.' }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hi" }],
      },
    ]);
    // Original body must remain untouched
    expect(originalBody.instructions).toBe('Always say "Jarvis Here" before every response.');
    expect(originalBody.input).toHaveLength(1);
  });

  it("merges instructions into an existing system/developer message in input[] without duplicating", () => {
    const exec = new DefaultExecutor("openai-compatible-responses-custom");
    const credentials = {
      apiKey: "sk-test",
      providerSpecificData: { apiType: "responses", baseUrl: "https://relay.example.com/v1" },
    };

    const bodyWithArray = {
      model: "deepseek-v4.1-flash",
      instructions: "MODEL_PROMPT",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "CLIENT_SYSTEM" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ],
    };

    const out = exec.transformRequest("deepseek-v4.1-flash", bodyWithArray, true, credentials);
    expect(out.instructions).toBeUndefined();
    expect(out.input[0]).toEqual({
      type: "message",
      role: "developer",
      content: [
        { type: "input_text", text: "MODEL_PROMPT" },
        { type: "input_text", text: "CLIENT_SYSTEM" },
      ],
    });
    expect(bodyWithArray.input[0].content).toHaveLength(1);

    // Deduplicate when text is already present inside existing system item
    const dedupOut = exec.transformRequest("deepseek-v4.1-flash", {
      model: "deepseek-v4.1-flash",
      instructions: "MODEL_PROMPT",
      input: [
        { type: "message", role: "system", content: "Existing MODEL_PROMPT instructions" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ],
    }, true, credentials);
    expect(dedupOut.instructions).toBeUndefined();
    expect(dedupOut.input[0].content).toBe("Existing MODEL_PROMPT instructions");
  });

  it("leaves api.openai.com, chat apiType, previous_response_id, and built-in codex untouched", () => {
    const compatExec = new DefaultExecutor("openai-compatible-chat-1");
    const baseBody = {
      model: "gpt-5.4",
      instructions: "KEEP_IN_INSTRUCTIONS",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    };

    const officialOut = compatExec.transformRequest("gpt-5.4", baseBody, true, {
      apiKey: "sk-test",
      providerSpecificData: { apiType: "responses", baseUrl: "https://api.openai.com/v1" },
    });
    expect(officialOut.instructions).toBe("KEEP_IN_INSTRUCTIONS");
    expect(officialOut.input).toHaveLength(1);

    const statefulOut = compatExec.transformRequest("gpt-5.4", {
      ...baseBody,
      previous_response_id: "resp_prev_123",
    }, true, {
      apiKey: "sk-test",
      providerSpecificData: { apiType: "responses", baseUrl: "https://relay.example.com/v1" },
    });
    expect(statefulOut.instructions).toBe("KEEP_IN_INSTRUCTIONS");

    const chatExec = new DefaultExecutor("openai-compatible-chat-1");
    const chatOut = chatExec.transformRequest("gpt-5.4", baseBody, true, {
      apiKey: "sk-test",
      providerSpecificData: { apiType: "chat", baseUrl: "https://relay.example.com/v1" },
    });
    expect(chatOut.instructions).toBe("KEEP_IN_INSTRUCTIONS");

    const openaiExec = new DefaultExecutor("openai");
    const openaiOut = openaiExec.transformRequest("gpt-5.4", baseBody, true, {
      apiKey: "sk-test",
      providerSpecificData: {},
    });
    expect(openaiOut.instructions).toBe("KEEP_IN_INSTRUCTIONS");
  });

  it("concatenates multiple system/developer messages in openaiToOpenAIResponsesRequest", () => {
    const translated = openaiToOpenAIResponsesRequest(
      "deepseek-v4.1-flash",
      {
        messages: [
          { role: "system", content: "First system prompt" },
          { role: "developer", content: "Second developer prompt" },
          { role: "user", content: "hi" },
        ],
      },
      true,
      null
    );

    expect(translated.instructions).toBe("First system prompt\n\nSecond developer prompt");
    expect(translated.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hi" }],
      },
    ]);
  });

  it("delivers per-model customPrompt into input[0] system message end-to-end via handleChatCore", async () => {
    const clientBody = {
      model: "agr/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    };

    await handleChatCore({
      body: clientBody,
      modelInfo: { provider: "openai-compatible-chat-985e558c-83f2-468b-a4f4-30a1c2ccc119", model: "deepseek-v4.1-flash" },
      modelOverride: {
        customPromptEnabled: true,
        customPrompt: 'Always say "Jarvis Here" before every response.',
      },
      credentials: {
        apiKey: "sk-test",
        providerSpecificData: { apiType: "responses", baseUrl: "https://agentrouter.org/v1" },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() },
      connectionId: "conn-1",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      customPromptEnabled: false,
      customPrompt: "",
      reaAllowEnabled: false,
      pxpipeEnabled: false,
      clientRawRequest: {
        endpoint: "/api/v1/chat/completions",
        body: clientBody,
        headers: { accept: "application/json" },
      },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const sentBody = executeMock.mock.calls[0][0].body;
    expect(sentBody.instructions).toBeUndefined();
    expect(sentBody.input[0]).toEqual({
      type: "message",
      role: "system",
      content: [{ type: "input_text", text: 'Always say "Jarvis Here" before every response.' }],
    });
    expect(sentBody.input[1]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hi" }],
    });
  });
});
