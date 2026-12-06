import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Keep this suite away from the real ~/.9router database.
const dataDir = mkdtempSync(join(tmpdir(), "9r-model-overrides-"));
process.env.DATA_DIR = dataDir;

const {
  getModelOverride,
  getOverridesByProvider,
  setModelOverride,
  deleteModelOverride,
} = await import("@/lib/db/repos/modelOverridesRepo.js");
const { POST: postOverride } = await import("@/app/api/models/overrides/route.js");

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows may keep the SQLite file open until the worker exits.
  }
});

describe("model overrides repo", () => {
  it("stores, merges and reads overrides by base model id", async () => {
    await setModelOverride("codex", "gpt-5.6-terra", {
      contextWindow: 123456,
      effort: "HIGH",
      accountIds: ["acc-a", "acc-b", "acc-a"],
    });

    expect(await getModelOverride("codex", "gpt-5.6-terra(high)")).toEqual({
      contextWindow: 123456,
      effort: "high",
      accountIds: ["acc-a", "acc-b"],
    });

    await setModelOverride("codex", "gpt-5.6-terra", { effort: null });

    expect(await getModelOverride("codex", "gpt-5.6-terra")).toEqual({
      contextWindow: 123456,
      accountIds: ["acc-a", "acc-b"],
    });
  });

  it("removes the entry when the last field is cleared", async () => {
    await setModelOverride("codex", "gpt-5.6-sol", { effort: "low" });
    expect(await getModelOverride("codex", "gpt-5.6-sol")).toEqual({ effort: "low" });

    await setModelOverride("codex", "gpt-5.6-sol", { effort: "" });
    expect(await getModelOverride("codex", "gpt-5.6-sol")).toBeNull();
    expect(await getOverridesByProvider("codex")).toEqual({
      "gpt-5.6-terra": { contextWindow: 123456, accountIds: ["acc-a", "acc-b"] },
    });
  });

  it("stores, preserves on disable, and clears per-model custom system prompt", async () => {
    await setModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017", {
      customPromptEnabled: true,
      customPrompt: "Reply in concise Vietnamese.",
    });

    expect(
      await getModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017")
    ).toEqual({
      customPromptEnabled: true,
      customPrompt: "Reply in concise Vietnamese.",
    });

    await setModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017", {
      customPromptEnabled: false,
    });

    expect(
      await getModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017")
    ).toEqual({
      customPrompt: "Reply in concise Vietnamese.",
    });

    await setModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017", {
      customPromptEnabled: false,
      customPrompt: null,
    });

    expect(
      await getModelOverride("anthropic-compatible-chat-1", "deepseek-ai/DeepSeek-V4.1-Flash-1017")
    ).toBeNull();
  });

  it("validates and persists customPrompt fields through POST /api/models/overrides", async () => {
    const badToggle = await postOverride(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai",
          modelId: "gpt-4o",
          customPromptEnabled: "yes",
        }),
      })
    );
    expect(badToggle.status).toBe(400);

    const badText = await postOverride(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai",
          modelId: "gpt-4o",
          customPrompt: 123,
        }),
      })
    );
    expect(badText.status).toBe(400);

    const savedRes = await postOverride(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai",
          modelId: "gpt-4o",
          customPromptEnabled: true,
          customPrompt: "Be concise.",
        }),
      })
    );
    expect(savedRes.status).toBe(200);
    expect(await savedRes.json()).toEqual({
      success: true,
      override: { customPromptEnabled: true, customPrompt: "Be concise." },
    });

    await deleteModelOverride("openai", "gpt-4o");
  });

  it("deletes a single override and keeps the rest", async () => {
    expect(await deleteModelOverride("codex", "gpt-5.6-terra")).toBe(true);
    expect(await getOverridesByProvider("codex")).toEqual({});
    expect(await getModelOverride("codex", "gpt-5.6-terra")).toBeNull();
  });
});
