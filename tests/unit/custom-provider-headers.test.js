import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHROME_USER_AGENT,
  USER_AGENT_PRESETS,
  applyUserAgentPreset,
  buildCustomProviderHeaders,
  findUserAgentPresetId,
  splitCustomProviderHeaders,
} from "@/shared/utils/customProviderHeaders";

describe("USER_AGENT_PRESETS and companion header helpers", () => {
  it("exposes presets for codex, claude code, opencode, pi, omp, deepseek harness, deepseek tui, gemini cli, and chrome", () => {
    const ids = USER_AGENT_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "codex",
      "claude-code",
      "opencode",
      "opencode-google",
      "pi",
      "omp",
      "deepseek-harness",
      "deepseek-tui",
      "gemini-cli",
      "chrome",
    ]);
  });

  it("matches exact preset ids via findUserAgentPresetId and returns empty for blank or custom UA", () => {
    expect(findUserAgentPresetId("")).toBe("");
    expect(findUserAgentPresetId("custom-agent/9.9.9")).toBe("");
    expect(findUserAgentPresetId("opencode/1.2.27 ai-sdk/google")).toBe("opencode-google");
    expect(findUserAgentPresetId("  codex_cli_rs/0.177.1  ")).toBe("codex");
    expect(findUserAgentPresetId(DEFAULT_CHROME_USER_AGENT)).toBe("chrome");
  });

  it("applies companion headers, cleans up previous preset companion headers on switch, and preserves unrelated custom headers", () => {
    const step1 = applyUserAgentPreset("opencode-google", [
      { key: "X-Custom-Keep", value: "abc" },
    ]);
    expect(step1).toEqual({
      customUserAgent: "opencode/1.2.27 ai-sdk/google",
      customHeaders: [
        { key: "X-Custom-Keep", value: "abc" },
        { key: "x-opencode-client", value: "cli" },
      ],
    });

    // Switch to Claude Code: removes x-opencode-client: cli, keeps X-Custom-Keep, adds x-app: cli
    const step2 = applyUserAgentPreset("claude-code", step1.customHeaders);
    expect(step2).toEqual({
      customUserAgent: "claude-cli/2.1.337 (external, cli)",
      customHeaders: [
        { key: "X-Custom-Keep", value: "abc" },
        { key: "x-app", value: "cli" },
      ],
    });

    // If user customized x-app value away from preset default, keep their value when switching or applying
    const customized = applyUserAgentPreset("codex", [
      { key: "x-app", value: "custom-app" },
      { key: "X-Custom-Keep", value: "abc" },
    ]);
    expect(customized).toEqual({
      customUserAgent: "codex_cli_rs/0.177.1",
      customHeaders: [
        { key: "x-app", value: "custom-app" },
        { key: "X-Custom-Keep", value: "abc" },
        { key: "originator", value: "codex_cli_rs" },
      ],
    });

    // Chrome preset resets customUserAgent to "" and cleans up companion headers
    const reset = applyUserAgentPreset("chrome", customized.customHeaders);
    expect(reset).toEqual({
      customUserAgent: "",
      customHeaders: [
        { key: "x-app", value: "custom-app" },
        { key: "X-Custom-Keep", value: "abc" },
      ],
    });

    expect(applyUserAgentPreset("unknown-id", [])).toBeNull();
  });

  it("roundtrips cleanly with buildCustomProviderHeaders and splitCustomProviderHeaders", () => {
    const applied = applyUserAgentPreset("opencode-google", []);
    const built = buildCustomProviderHeaders(applied.customUserAgent, applied.customHeaders);
    expect(built).toEqual([
      { key: "User-Agent", value: "opencode/1.2.27 ai-sdk/google" },
      { key: "x-opencode-client", value: "cli" },
    ]);

    const split = splitCustomProviderHeaders(built);
    expect(split).toEqual({
      customUserAgent: "opencode/1.2.27 ai-sdk/google",
      customHeaders: [{ key: "x-opencode-client", value: "cli" }],
    });
  });
});
