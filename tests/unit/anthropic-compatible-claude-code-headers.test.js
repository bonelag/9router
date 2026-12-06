import { describe, expect, it } from "vitest";
import {
  isClaudeCodeCustomHeaders,
  resolveAnthropicCompatibleMessagesUrl,
} from "../../open-sse/utils/customHeaders.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { CLAUDE_SYSTEM_PROMPT } from "../../open-sse/config/appConstants.js";

describe("anthropic-compatible Claude Code custom header support", () => {
  it("detects Claude Code identity from custom User-Agent or x-app headers", () => {
    expect(
      isClaudeCodeCustomHeaders({
        headersEnabled: true,
        customHeaders: [{ key: "User-Agent", value: "claude-cli/2.1.0 (external, cli)" }],
      })
    ).toBe(true);
    expect(
      isClaudeCodeCustomHeaders({
        headersEnabled: true,
        customHeaders: [{ key: "X-App", value: "cli" }],
      })
    ).toBe(true);
    expect(
      isClaudeCodeCustomHeaders({
        headersEnabled: false,
        customHeaders: [{ key: "User-Agent", value: "claude-cli/2.1.0 (external, cli)" }],
      })
    ).toBe(false);
    expect(
      isClaudeCodeCustomHeaders({
        headersEnabled: true,
        customHeaders: [{ key: "User-Agent", value: "Mozilla/5.0 Chrome/136.0.0.0" }],
      })
    ).toBe(false);
  });

  it("resolves /messages without duplicating /v1", () => {
    expect(resolveAnthropicCompatibleMessagesUrl("https://api.xingchiapi.com/v1")).toBe(
      "https://api.xingchiapi.com/v1/messages"
    );
    expect(resolveAnthropicCompatibleMessagesUrl("https://api.xingchiapi.com/v1/")).toBe(
      "https://api.xingchiapi.com/v1/messages"
    );
    expect(resolveAnthropicCompatibleMessagesUrl("https://api.xingchiapi.com/v1/messages")).toBe(
      "https://api.xingchiapi.com/v1/messages"
    );
    expect(resolveAnthropicCompatibleMessagesUrl("https://api.xingchiapi.com")).toBe(
      "https://api.xingchiapi.com/v1/messages"
    );
  });

  it("preserves and injects Claude Code system prompt, metadata, and headers when claude-cli UA is configured", () => {
    const provider = "anthropic-compatible-xingchi";
    const credentials = {
      apiKey: "sk-test-xingchi",
      providerSpecificData: {
        baseUrl: "https://api.xingchiapi.com/v1",
        headersEnabled: true,
        customHeaders: [{ key: "User-Agent", value: "claude-cli/2.1.0 (external, cli)" }],
      },
    };

    const prepared = prepareClaudeRequest(
      {
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: [
          { type: "text", text: CLAUDE_SYSTEM_PROMPT },
          { type: "text", text: "Be concise." },
        ],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      provider,
      credentials.apiKey,
      "conn-1",
      null,
      null,
      { preserveClaudeCodeIdentity: true }
    );

    expect(prepared.system.some((b) => b.text?.includes("You are Claude Code"))).toBe(true);

    const executor = new DefaultExecutor(provider);
    const transformed = executor.transformRequest(
      "claude-sonnet-4-6",
      {
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: "Be concise.",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      true,
      credentials
    );

    expect(Array.isArray(transformed.system)).toBe(true);
    expect(transformed.system[0].text).toBe(CLAUDE_SYSTEM_PROMPT);
    expect(transformed.system[1].text).toBe("Be concise.");
    expect(transformed.metadata?.user_id).toMatch(/^user_[a-f0-9]{64}_account__session_/);

    const headers = executor.buildHeaders(
      credentials,
      true,
      "https://api.xingchiapi.com/v1/messages",
      "claude-sonnet-4-6",
      transformed
    );

    expect(headers["user-agent"]).toBe("claude-cli/2.1.0 (external, cli)");
    expect(headers["x-app"]).toBe("cli");
    expect(headers["Anthropic-Beta"]).toContain("claude-code-20250219");
    expect(headers["x-api-key"]).toBe("sk-test-xingchi");
    expect(headers["Authorization"]).toBe("Bearer sk-test-xingchi");
  });

  it("keeps stripping Claude Code identity on default non-Claude-Code third-party gateways", () => {
    const provider = "anthropic-compatible-agentrouter";
    const credentials = {
      apiKey: "sk-test-agentrouter",
      providerSpecificData: {
        baseUrl: "https://agentrouter.example/v1",
        headersEnabled: true,
        customHeaders: [{ key: "User-Agent", value: "Mozilla/5.0 Chrome/136.0.0.0" }],
      },
    };

    const executor = new DefaultExecutor(provider);
    const transformed = executor.transformRequest(
      "claude-sonnet-4-6",
      {
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: [
          { type: "text", text: CLAUDE_SYSTEM_PROMPT },
          { type: "text", text: "User system prompt" },
        ],
        metadata: { user_id: "user_abc" },
        thinking: { type: "enabled", budget_tokens: 2048 },
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      true,
      credentials
    );

    expect(transformed.system).toEqual([{ type: "text", text: "User system prompt" }]);
    expect(transformed.metadata).toBeUndefined();
    expect(transformed.thinking).toBeUndefined();

    const headers = executor.buildHeaders(
      credentials,
      true,
      "https://agentrouter.example/v1/messages",
      "claude-sonnet-4-6",
      transformed
    );

    expect(headers["x-app"]).toBeUndefined();
    expect(headers["Anthropic-Beta"]).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
  });
});
