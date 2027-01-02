// Locks openai-compatible apiType resolution: the stored apiType on the
// connection's providerSpecificData (kept in sync with the node) is
// authoritative, and the node-ID substring is only a legacy fallback.
//
// Regression for: editing a node's apiType to "responses" had no effect because
// runtime derived chat/responses from the immutable node ID string
// (`openai-compatible-<chat|responses>-<uuid>`) instead of the stored value.
import { describe, it, expect } from "vitest";
import { resolveOpenAICompatibleApiType, getTargetFormat } from "open-sse/services/provider.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { BaseExecutor } from "open-sse/executors/base.js";

const CHAT_ID = "openai-compatible-chat-3d8d3de8-1206-47ee-a42f-22113a5f2387";
const RESPONSES_ID = "openai-compatible-responses-11111111-2222-3333-4444-555555555555";
const GEMINI_ID = "openai-compatible-gemini-99999999-8888-7777-6666-555555555555";
const BASE = "https://api.ericding.io.vn/v1";

function creds(apiType, baseUrl = BASE) {
  return { providerSpecificData: apiType === undefined ? { baseUrl } : { baseUrl, apiType } };
}

describe("resolveOpenAICompatibleApiType", () => {
  it("prefers stored apiType over the ID substring (edited node on a legacy -chat- ID)", () => {
    expect(resolveOpenAICompatibleApiType(CHAT_ID, creds("responses"))).toBe("responses");
    expect(resolveOpenAICompatibleApiType(CHAT_ID, creds("gemini"))).toBe("gemini");
    expect(resolveOpenAICompatibleApiType(RESPONSES_ID, creds("chat"))).toBe("chat");
    expect(resolveOpenAICompatibleApiType(GEMINI_ID, creds("chat"))).toBe("chat");
  });

  it("falls back to the ID substring when apiType is absent", () => {
    expect(resolveOpenAICompatibleApiType(CHAT_ID, creds(undefined))).toBe("chat");
    expect(resolveOpenAICompatibleApiType(RESPONSES_ID, creds(undefined))).toBe("responses");
    expect(resolveOpenAICompatibleApiType(GEMINI_ID, creds(undefined))).toBe("gemini");
    expect(resolveOpenAICompatibleApiType(CHAT_ID, null)).toBe("chat");
    expect(resolveOpenAICompatibleApiType(RESPONSES_ID, null)).toBe("responses");
    expect(resolveOpenAICompatibleApiType(GEMINI_ID, null)).toBe("gemini");
  });

  it("ignores an invalid stored apiType and falls back to the ID", () => {
    expect(resolveOpenAICompatibleApiType(RESPONSES_ID, creds("bogus"))).toBe("responses");
    expect(resolveOpenAICompatibleApiType(GEMINI_ID, creds("bogus"))).toBe("gemini");
    expect(resolveOpenAICompatibleApiType(CHAT_ID, creds(""))).toBe("chat");
  });
});

describe("getTargetFormat", () => {
  it("selects openai-responses or gemini when the stored apiType is set (even on a -chat- ID)", () => {
    expect(getTargetFormat(CHAT_ID, creds("responses"))).toBe("openai-responses");
    expect(getTargetFormat(CHAT_ID, creds("gemini"))).toBe("gemini");
  });

  it("selects openai for chat, and honors stored chat over a -responses- or -gemini- ID", () => {
    expect(getTargetFormat(CHAT_ID, creds(undefined))).toBe("openai");
    expect(getTargetFormat(RESPONSES_ID, creds("chat"))).toBe("openai");
    expect(getTargetFormat(GEMINI_ID, creds("chat"))).toBe("openai");
  });

  it("keeps the ID-based fallback when credentials are absent", () => {
    expect(getTargetFormat(RESPONSES_ID)).toBe("openai-responses");
    expect(getTargetFormat(GEMINI_ID)).toBe("gemini");
    expect(getTargetFormat(CHAT_ID)).toBe("openai");
  });
});

describe("executor buildUrl endpoint path", () => {
  for (const [name, Ex] of [["DefaultExecutor", DefaultExecutor], ["BaseExecutor", BaseExecutor]]) {
    describe(name, () => {
      const ex = new Ex(CHAT_ID);

      it("routes to /responses when stored apiType is responses, despite the -chat- ID", () => {
        expect(ex.buildUrl("cx/gpt-5.6-sol", true, 0, creds("responses"))).toBe(`${BASE}/responses`);
      });

      it("routes to /v1beta/models/:generateContent or :streamGenerateContent when apiType is gemini", () => {
        expect(ex.buildUrl("gemini-4-neon-high", true, 0, creds("gemini", "https://api.example.com/v1"))).toBe(
          "https://api.example.com/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse"
        );
        expect(ex.buildUrl("gemini-4-neon-high", false, 0, creds("gemini", "https://api.example.com"))).toBe(
          "https://api.example.com/v1beta/models/gemini-4-neon-high:generateContent"
        );
        expect(ex.buildUrl("gemini-2.5-flash", true, 0, creds("gemini", "https://generativelanguage.googleapis.com/v1beta/models"))).toBe(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
      });

      it("routes to /chat/completions when apiType is chat", () => {
        expect(ex.buildUrl("cx/gpt-5.6-sol", true, 0, creds("chat"))).toBe(`${BASE}/chat/completions`);
      });

      it("falls back to the ID substring (legacy) when apiType is absent", () => {
        expect(ex.buildUrl("cx/gpt-5.6-sol", true, 0, creds(undefined))).toBe(`${BASE}/chat/completions`);
        const exResp = new Ex(RESPONSES_ID);
        expect(exResp.buildUrl("m", true, 0, creds(undefined))).toBe(`${BASE}/responses`);
        const exGem = new Ex(GEMINI_ID);
        expect(exGem.buildUrl("gemini-2.5-pro", false, 0, creds(undefined, "https://api.example.com/v1"))).toBe(
          "https://api.example.com/v1beta/models/gemini-2.5-pro:generateContent"
        );
      });
    });
  }
});
