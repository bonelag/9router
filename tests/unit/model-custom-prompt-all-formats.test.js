import { beforeEach, describe, expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { ROLE } from "../../open-sse/translator/schema/roles.js";
import { moveSystemInstructionToContents } from "../../open-sse/executors/antigravity.js";

const capturedCalls = [];

vi.mock("../../open-sse/executors/index.js", async () => {
  const actual = await vi.importActual("../../open-sse/executors/index.js");
  return {
    ...actual,
    getExecutor: (provider) => {
      const real = actual.getExecutor(provider);
      return {
        provider,
        config: real.config,
        noAuth: true,
        execute: async ({ model, body, stream, credentials }) => {
          const transformedBody = typeof real.transformRequest === "function"
            ? real.transformRequest(model, body, stream, credentials)
            : body;
          const wireBody = transformedBody && typeof transformedBody === "object"
            ? JSON.parse(JSON.stringify(transformedBody))
            : transformedBody;
          capturedCalls.push({
            provider,
            model,
            stream,
            credentials,
            wireBody,
            rawTransformed: transformedBody,
            url: typeof real.buildUrl === "function" ? real.buildUrl(model, stream, 0, credentials) : "",
          });
          return {
            response: new Response(JSON.stringify({ id: "test_ok", choices: [{ message: { role: "assistant", content: "ok" } }], content: [{ type: "text", text: "ok" }], candidates: [{ content: { parts: [{ text: "ok" }] } }], output: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
            url: "https://mock.upstream.local/v1",
            headers: {},
            transformedBody,
            responseFormat: real?.config?.format || "openai",
          };
        },
        parseError: (res, text) => ({ status: res.status, message: text }),
      };
    },
  };
});

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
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

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(() => ({ finish: vi.fn(), touch: vi.fn() })),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const PROMPT = 'Always say "Jarvis Here" before every response.';

function collectStrings(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function containsText(value, expected) {
  return collectStrings(value).some((s) => s.includes(expected));
}

function makeLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    nextTag: () => "tag1",
    tagForSession: () => "sess1",
    fmtThink: () => null,
    line: vi.fn(),
    errorLine: vi.fn(),
  };
}

async function runCore({
  provider,
  model,
  body,
  credentials = { apiKey: "sk-test", accessToken: "tok-test", providerSpecificData: {} },
  sourceFormatOverride,
  endpoint = "/v1/chat/completions",
  userAgent = "vitest",
  headers = {},
  modelOverride = { customPromptEnabled: true, customPrompt: PROMPT },
}) {
  return handleChatCore({
    body,
    modelInfo: { provider, model },
    credentials,
    log: makeLog(),
    connectionId: "conn-test",
    userAgent,
    apiKey: "9r-test-key",
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    customPromptEnabled: false,
    customPrompt: "",
    customPromptPairs: [],
    reaAllowEnabled: false,
    pxpipeEnabled: false,
    sourceFormatOverride,
    modelOverride,
    clientRawRequest: {
      endpoint,
      body,
      headers: {
        accept: "application/json",
        "user-agent": userAgent,
        ...headers,
      },
    },
  });
}

describe("per-model system prompt injection across all API formats and providers", () => {
  beforeEach(() => {
    capturedCalls.length = 0;
  });

  it("1a. OpenAI Chat -> openai / openai-compatible (chat) injects into messages[0] when absent and appends when present", async () => {
    await runCore({
      provider: "openai-compatible-chat-1",
      model: "gpt-4o",
      credentials: { apiKey: "sk-1", providerSpecificData: { apiType: "chat", baseUrl: "https://relay.example.com/v1" } },
      body: { model: "p/gpt-4o", stream: false, messages: [{ role: ROLE.USER, content: "hi" }] },
    });
    expect(capturedCalls[0].wireBody.messages[0]).toEqual({ role: "system", content: PROMPT });

    await runCore({
      provider: "openai",
      model: "gpt-4o",
      body: {
        model: "openai/gpt-4o",
        stream: false,
        messages: [
          { role: ROLE.SYSTEM, content: "Base system." },
          { role: ROLE.USER, content: "hi" },
        ],
      },
    });
    expect(capturedCalls[1].wireBody.messages[0]).toEqual({ role: "system", content: `Base system.\n\n${PROMPT}` });

    await runCore({
      provider: "openai",
      model: "gpt-4o",
      body: {
        model: "openai/gpt-4o",
        stream: false,
        messages: [
          { role: ROLE.SYSTEM, content: [{ type: "text", text: "Array system." }] },
          { role: ROLE.USER, content: "hi" },
        ],
      },
    });
    expect(capturedCalls[2].wireBody.messages[0].content).toEqual([
      { type: "text", text: "Array system." },
      { type: "text", text: PROMPT },
    ]);
  });

  it("1b. OpenAI Chat -> third-party openai-compatible (responses) delivers prompt in input[0] role=system and strips instructions", async () => {
    const compatCreds = {
      apiKey: "sk-relay",
      providerSpecificData: { apiType: "responses", baseUrl: "https://agentrouter.org/v1" },
    };
    await runCore({
      provider: "openai-compatible-chat-agr",
      model: "deepseek-v4.1-flash",
      credentials: compatCreds,
      body: { model: "agr/deepseek-v4.1-flash", stream: false, messages: [{ role: ROLE.USER, content: "hi" }] },
    });
    const out1 = capturedCalls[0].wireBody;
    expect(out1.instructions).toBeUndefined();
    expect(out1.input[0]).toEqual({
      type: "message",
      role: "system",
      content: [{ type: "input_text", text: PROMPT }],
    });

    await runCore({
      provider: "openai-compatible-chat-agr",
      model: "deepseek-v4.1-flash",
      credentials: compatCreds,
      body: {
        model: "agr/deepseek-v4.1-flash",
        stream: false,
        messages: [
          { role: ROLE.SYSTEM, content: "Client system." },
          { role: ROLE.USER, content: "hi" },
        ],
      },
    });
    const out2 = capturedCalls[1].wireBody;
    expect(out2.instructions).toBeUndefined();
    expect(out2.input[0].role).toBe("system");
    expect(out2.input[0].content[0].text).toContain("Client system.");
    expect(out2.input[0].content[0].text).toContain(PROMPT);
  });

  it("2. OpenAI Responses (/v1/responses) with array OR plain string input delivers prompt to both api.openai.com and third-party gateways", async () => {
    const thirdPartyCreds = {
      apiKey: "sk-relay",
      providerSpecificData: { apiType: "responses", baseUrl: "https://agentrouter.org/v1" },
    };
    const officialCreds = {
      apiKey: "sk-openai",
      providerSpecificData: { apiType: "responses", baseUrl: "https://api.openai.com/v1" },
    };

    // Plain string input with NO instructions -> official OpenAI
    await runCore({
      provider: "openai-compatible-chat-official",
      model: "gpt-4o",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: officialCreds,
      body: { model: "off/gpt-4o", input: "hi", stream: false },
    });
    expect(capturedCalls[0].wireBody.instructions).toBe(PROMPT);

    // Plain string input with NO instructions -> third-party relay (moved into input[0] role=system)
    await runCore({
      provider: "openai-compatible-chat-agr",
      model: "deepseek-v4.1-flash",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: thirdPartyCreds,
      body: { model: "agr/deepseek-v4.1-flash", input: "hi", stream: false },
    });
    const relayStringOut = capturedCalls[1].wireBody;
    expect(relayStringOut.instructions).toBeUndefined();
    expect(relayStringOut.input).toEqual([
      { type: "message", role: "system", content: [{ type: "input_text", text: PROMPT }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ]);

    // Array input with NO instructions -> third-party relay
    await runCore({
      provider: "openai-compatible-chat-agr",
      model: "deepseek-v4.1-flash",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: thirdPartyCreds,
      body: {
        model: "agr/deepseek-v4.1-flash",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: false,
      },
    });
    const relayArrayOut = capturedCalls[2].wireBody;
    expect(relayArrayOut.instructions).toBeUndefined();
    expect(relayArrayOut.input[0]).toEqual({
      type: "message",
      role: "system",
      content: [{ type: "input_text", text: PROMPT }],
    });

    // Array input with existing instructions -> official OpenAI
    await runCore({
      provider: "openai-compatible-chat-official",
      model: "gpt-4o",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: officialCreds,
      body: {
        model: "off/gpt-4o",
        instructions: "Existing instructions.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: false,
      },
    });
    expect(capturedCalls[3].wireBody.instructions).toBe(`Existing instructions.\n\n${PROMPT}`);
  });

  it("3. OpenAI Responses (/v1/responses) -> OpenAI Chat target translates string & array input and injects into messages[0]", async () => {
    const chatCreds = { apiKey: "sk-chat", providerSpecificData: { apiType: "chat", baseUrl: "https://api.example.com/v1" } };

    await runCore({
      provider: "openai-compatible-chat-node",
      model: "gpt-4o",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: chatCreds,
      body: { model: "node/gpt-4o", input: "hello plain string", stream: false },
    });
    expect(capturedCalls[0].wireBody.messages[0]).toEqual({ role: "system", content: PROMPT });

    await runCore({
      provider: "openai-compatible-chat-node",
      model: "gpt-4o",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: chatCreds,
      body: {
        model: "node/gpt-4o",
        instructions: "Base responses instr.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: false,
      },
    });
    expect(capturedCalls[1].wireBody.messages[0]).toEqual({
      role: "system",
      content: `Base responses instr.\n\n${PROMPT}`,
    });
  });

  it("4. Anthropic Messages (/v1/messages) -> anthropic, claude, and anthropic-compatible-* (standard & Claude-Code headers)", async () => {
    // Anthropic without system
    await runCore({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      endpoint: "/v1/messages",
      sourceFormatOverride: FORMATS.CLAUDE,
      credentials: { apiKey: "sk-ant-api03-test", providerSpecificData: {} },
      body: {
        model: "anthropic/claude-sonnet-4-6",
        max_tokens: 128,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(containsText(capturedCalls[0].wireBody.system, PROMPT)).toBe(true);

    // Claude OAuth passthrough with cached Claude Code system array
    await runCore({
      provider: "claude",
      model: "claude-sonnet-4-6",
      endpoint: "/v1/messages",
      sourceFormatOverride: FORMATS.CLAUDE,
      userAgent: "claude-cli/2.1.63",
      headers: { "user-agent": "claude-cli/2.1.63" },
      credentials: { accessToken: "sk-ant-oat01-test", providerSpecificData: {} },
      body: {
        model: "cc/claude-sonnet-4-6",
        max_tokens: 128,
        stream: false,
        system: [
          {
            type: "text",
            text: "You are Claude Code, Anthropic's official CLI for Claude.",
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    });
    expect(Array.isArray(capturedCalls[1].wireBody.system)).toBe(true);
    expect(capturedCalls[1].wireBody.system.some((b) => b?.text?.includes(PROMPT))).toBe(true);

    // Third-party anthropic-compatible without CC custom headers (sanitizes CC spoof but preserves model prompt)
    await runCore({
      provider: "anthropic-compatible-relay-1",
      model: "claude-sonnet-4-6",
      endpoint: "/v1/messages",
      sourceFormatOverride: FORMATS.CLAUDE,
      credentials: {
        apiKey: "sk-relay",
        providerSpecificData: { baseUrl: "https://api.xingchiapi.com/v1" },
      },
      body: {
        model: "xc/claude-sonnet-4-6",
        max_tokens: 128,
        stream: false,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(containsText(capturedCalls[2].wireBody.system, PROMPT)).toBe(true);

    // Third-party anthropic-compatible WITH CC custom headers (keeps CC block + model prompt)
    await runCore({
      provider: "anthropic-compatible-relay-2",
      model: "claude-sonnet-4-6",
      endpoint: "/v1/messages",
      sourceFormatOverride: FORMATS.CLAUDE,
      credentials: {
        apiKey: "sk-relay",
        providerSpecificData: {
          baseUrl: "https://api.xingchiapi.com/v1",
          headersEnabled: true,
          customHeaders: [{ key: "User-Agent", value: "claude-cli/2.1.63" }],
        },
      },
      body: {
        model: "xc2/claude-sonnet-4-6",
        max_tokens: 128,
        stream: false,
        system: "Custom user system.",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    const xc2Sys = capturedCalls[3].wireBody.system;
    expect(Array.isArray(xc2Sys)).toBe(true);
    expect(xc2Sys.some((b) => b?.text?.includes("You are Claude Code"))).toBe(true);
    expect(xc2Sys.some((b) => b?.text?.includes(PROMPT))).toBe(true);
  });

  it("5. Gemini (/v1beta/models style + Gemini wire) -> gemini, gemini-cli, vertex, antigravity, google-ai-plan", async () => {
    const cases = [
      { provider: "gemini", model: "gemini-2.5-flash", creds: { apiKey: "AIza-test", providerSpecificData: {} } },
      { provider: "gemini-cli", model: "gemini-2.5-flash", creds: { accessToken: "ya29-test", projectId: "proj-1", providerSpecificData: {} } },
      { provider: "vertex", model: "gemini-2.5-flash", creds: { apiKey: "vertex-key", providerSpecificData: { projectId: "proj-1" } } },
      { provider: "antigravity", model: "gemini-2.5-flash", creds: { accessToken: "ya29-ag", projectId: "ag-proj", providerSpecificData: {} } },
      { provider: "google-ai-plan", model: "gemini-2.5-flash", creds: { accessToken: "ya29-plan", providerSpecificData: {} } },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      await runCore({
        provider: c.provider,
        model: c.model,
        credentials: c.creds,
        body: {
          model: `${c.provider}/${c.model}`,
          stream: false,
          messages: [{ role: ROLE.USER, content: "hello gemini" }],
        },
      });
    }

    expect(containsText(capturedCalls[0].wireBody.systemInstruction, PROMPT)).toBe(true);
    expect(containsText(capturedCalls[1].wireBody.request?.systemInstruction, PROMPT)).toBe(true);
    expect(containsText(capturedCalls[2].wireBody.systemInstruction, PROMPT)).toBe(true);
    expect(containsText(capturedCalls[3].wireBody.request?.systemInstruction, PROMPT)).toBe(true);
    expect(String(capturedCalls[4].wireBody.system_instruction)).toContain(PROMPT);

    // Direct Gemini-formatted input body (e.g. from /v1beta/models/[...path]) also injects cleanly
    await runCore({
      provider: "gemini",
      model: "gemini-2.5-flash",
      sourceFormatOverride: FORMATS.GEMINI,
      credentials: { apiKey: "AIza-test", providerSpecificData: {} },
      body: {
        contents: [{ role: "user", parts: [{ text: "hello native gemini" }] }],
      },
    });
    expect(containsText(capturedCalls[5].wireBody.systemInstruction, PROMPT)).toBe(true);

    // Antigravity 429 retry helper moves systemInstruction (including model prompt) into contents
    const agMoved = moveSystemInstructionToContents(structuredClone(capturedCalls[3].wireBody));
    expect(containsText(agMoved.request.contents, PROMPT)).toBe(true);
  });

  it("6. Codex (/codex / /v1/responses) injects for standard Codex and Codex responsesLite (with & without additional_tools)", async () => {
    const codexCreds = { accessToken: "codex-tok", providerSpecificData: {} };

    // Standard Codex with plain string input
    await runCore({
      provider: "codex",
      model: "gpt-5.3-codex",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: codexCreds,
      body: { model: "cx/gpt-5.3-codex", input: "hi", stream: true },
    });
    expect(String(capturedCalls[0].wireBody.instructions)).toContain(PROMPT);

    // Codex responsesLite without existing additional_tools
    await runCore({
      provider: "codex",
      model: "gpt-6-luna",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      credentials: codexCreds,
      body: {
        model: "cx/gpt-6-luna",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: true,
      },
    });
    const liteNoPrefix = capturedCalls[1].wireBody;
    expect(liteNoPrefix.instructions).toBe("");
    expect(liteNoPrefix.input.some((it) => it?.role === "developer" && containsText(it.content, PROMPT))).toBe(true);

    // Codex responsesLite WITH pre-existing additional_tools + existing developer message (passthrough)
    await runCore({
      provider: "codex",
      model: "gpt-6-luna",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      userAgent: "codex_cli_rs/0.155.0",
      headers: { "user-agent": "codex_cli_rs/0.155.0" },
      credentials: codexCreds,
      body: {
        model: "cx/gpt-6-luna",
        instructions: "",
        input: [
          { type: "additional_tools", role: "developer", tools: [] },
          { type: "message", role: "developer", content: [{ type: "input_text", text: "Native dev rules" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
        stream: true,
      },
    });
    const liteWithDev = capturedCalls[2].wireBody;
    expect(liteWithDev.instructions).toBe("");
    expect(liteWithDev.input[1].role).toBe("developer");
    expect(containsText(liteWithDev.input[1].content, "Native dev rules")).toBe(true);
    expect(containsText(liteWithDev.input[1].content, PROMPT)).toBe(true);

    // Codex responsesLite WITH pre-existing additional_tools and NO developer message yet
    await runCore({
      provider: "codex",
      model: "gpt-6-luna",
      endpoint: "/v1/responses",
      sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
      userAgent: "codex_cli_rs/0.155.0",
      headers: { "user-agent": "codex_cli_rs/0.155.0" },
      credentials: codexCreds,
      body: {
        model: "cx/gpt-6-luna",
        instructions: "",
        input: [
          { type: "additional_tools", role: "developer", tools: [] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
        stream: true,
      },
    });
    const liteInserted = capturedCalls[3].wireBody;
    expect(liteInserted.instructions).toBe("");
    expect(liteInserted.input[1]).toEqual({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: PROMPT }],
    });
  });

  it("7. Special formats & executors: Kiro, CommandCode, Bedrock, ChatGPT, CodeBuddy CN/Intl, Ollama", async () => {
    // Kiro
    await runCore({
      provider: "kiro",
      model: "claude-sonnet-4.5",
      credentials: { accessToken: "kiro-tok", providerSpecificData: {} },
      body: { model: "kr/claude-sonnet-4.5", stream: false, messages: [{ role: ROLE.USER, content: "hi kiro" }] },
    });
    const kiroOut = capturedCalls[0].wireBody;
    expect(kiroOut.conversationState?.systemPrompt).toBeUndefined();
    expect(containsText(kiroOut.conversationState, PROMPT)).toBe(true);

    // CommandCode (source FORMATS.COMMANDCODE passthrough/direct)
    await runCore({
      provider: "commandcode",
      model: "commandcode-default",
      sourceFormatOverride: FORMATS.COMMANDCODE,
      credentials: { apiKey: "user_cc", providerSpecificData: {} },
      body: {
        model: "commandcode/commandcode-default",
        threadId: "t-1",
        params: {
          stream: true,
          messages: [{ role: "user", content: [{ type: "text", text: "hi cc" }] }],
        },
      },
    });
    expect(String(capturedCalls[1].wireBody.params?.system)).toContain(PROMPT);

    // Bedrock (Claude wire)
    await runCore({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      credentials: { apiKey: "bedrock-key", providerSpecificData: { region: "us-east-1" } },
      body: {
        model: "br/anthropic.claude-sonnet-4-5-20250929-v1:0",
        stream: false,
        messages: [{ role: ROLE.USER, content: "hi bedrock" }],
      },
    });
    expect(containsText(capturedCalls[2].wireBody.system, PROMPT)).toBe(true);

    // ChatGPT executor
    await runCore({
      provider: "chatgpt",
      model: "gpt-5.3",
      credentials: { accessToken: "cgpt-tok", providerSpecificData: { scopes: ["model.request"] } },
      body: { model: "chatgpt/gpt-5.3", stream: false, messages: [{ role: ROLE.USER, content: "hi chatgpt" }] },
    });
    const cgptOut = capturedCalls[3].wireBody;
    expect(
      String(cgptOut.instructions || "").includes(PROMPT) ||
      cgptOut.input?.some?.((it) => (it.role === "developer" || it.role === "system") && containsText(it.content, PROMPT))
    ).toBe(true);

    // CodeBuddy CN & Intl with Claude Code system prompt: WAF neutralizes CC identity while keeping custom model prompt
    await runCore({
      provider: "codebuddy-cn",
      model: "deepseek-v4",
      credentials: { apiKey: "cb-tok", providerSpecificData: {} },
      body: {
        model: "codebuddy-cn/deepseek-v4",
        stream: false,
        messages: [
          { role: ROLE.SYSTEM, content: "You are Claude Code, Anthropic's official CLI for coding." },
          { role: ROLE.USER, content: "hi cb-cn" },
        ],
      },
    });
    const cbCnSys = capturedCalls[4].wireBody.messages.filter((m) => m.role === "system");
    expect(containsText(cbCnSys, "You are Claude Code")).toBe(false);
    expect(containsText(cbCnSys, PROMPT)).toBe(true);

    await runCore({
      provider: "codebuddy-intl",
      model: "deepseek-v4.1-flash",
      credentials: { apiKey: "cb-intl-tok", providerSpecificData: {} },
      body: {
        model: "codebuddy-intl/deepseek-v4.1-flash",
        stream: false,
        messages: [
          { role: ROLE.SYSTEM, content: "You are Claude Code, Anthropic's official CLI for coding." },
          { role: ROLE.USER, content: "hi cb-intl" },
        ],
      },
    });
    const cbIntlSys = capturedCalls[5].wireBody.messages.filter((m) => m.role === "system");
    expect(containsText(cbIntlSys, "You are Claude Code")).toBe(false);
    expect(containsText(cbIntlSys, PROMPT)).toBe(true);

    // Ollama local (/v1/api/chat converts to OpenAI Chat wire)
    await runCore({
      provider: "ollama-local",
      model: "llama3.2",
      endpoint: "/v1/api/chat",
      credentials: { apiKey: "", providerSpecificData: {} },
      body: { model: "ollama-local/llama3.2", stream: false, messages: [{ role: ROLE.USER, content: "hi ollama" }] },
    });
    expect(capturedCalls[6].wireBody.messages[0]).toEqual({ role: "system", content: PROMPT });
  });

  it("8. Guardrails: disabled toggle injects nothing & sequential combo fallback does not leak prompt between models", async () => {
    const sharedCommandCodeBody = {
      model: "combo-x",
      threadId: "t-shared",
      params: {
        stream: true,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    };

    // First attempt: model A has custom prompt enabled
    await runCore({
      provider: "commandcode",
      model: "commandcode-default",
      sourceFormatOverride: FORMATS.COMMANDCODE,
      credentials: { apiKey: "user_cc", providerSpecificData: {} },
      body: sharedCommandCodeBody,
      modelOverride: { customPromptEnabled: true, customPrompt: PROMPT },
    });

    // Second attempt: model B has custom prompt disabled, sharing the exact same body object
    await runCore({
      provider: "commandcode",
      model: "commandcode-default",
      sourceFormatOverride: FORMATS.COMMANDCODE,
      credentials: { apiKey: "user_cc", providerSpecificData: {} },
      body: sharedCommandCodeBody,
      modelOverride: { customPromptEnabled: false, customPrompt: PROMPT },
    });

    expect(String(capturedCalls[0].wireBody.params?.system)).toContain(PROMPT);
    expect(capturedCalls[1].wireBody.params?.system).toBeUndefined();
    expect(sharedCommandCodeBody.params.system).toBeUndefined();

    // OpenAI Chat disabled check
    await runCore({
      provider: "openai",
      model: "gpt-4o",
      body: { model: "openai/gpt-4o", stream: false, messages: [{ role: ROLE.USER, content: "plain" }] },
      modelOverride: { customPromptEnabled: false, customPrompt: PROMPT },
    });
    expect(capturedCalls[2].wireBody.messages).toEqual([{ role: "user", content: "plain" }]);
  });
});
