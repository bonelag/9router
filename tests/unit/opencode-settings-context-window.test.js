import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const fsMock = vi.hoisted(() => ({
  store: null,
  readFile: vi.fn(async () => {
    if (fsMock.store === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return fsMock.store;
  }),
  writeFile: vi.fn(async (_p, content) => {
    fsMock.store = content;
  }),
  mkdir: vi.fn(async () => {}),
  access: vi.fn(async () => {}),
}));

const dbState = vi.hoisted(() => ({
  providerNodes: [],
  providerConnections: [],
  combos: [],
  customModels: [],
  modelAliases: {},
  modelOverrides: {},
}));

vi.mock("fs/promises", () => ({ default: fsMock, ...fsMock }));
vi.mock("../../src/app/api/cli-tools/resolveApiKey.js", () => ({
  resolveCliApiKey: vi.fn(async () => "test-key"),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderNodes: vi.fn(async () => dbState.providerNodes),
  getProviderConnections: vi.fn(async () => dbState.providerConnections),
  getCombos: vi.fn(async () => dbState.combos),
  getCustomModels: vi.fn(async () => dbState.customModels),
  getModelAliases: vi.fn(async () => dbState.modelAliases),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock("@/models", () => ({
  getProviderNodes: vi.fn(async () => dbState.providerNodes),
  getProviderConnections: vi.fn(async () => dbState.providerConnections),
  getCombos: vi.fn(async () => dbState.combos),
  getCustomModels: vi.fn(async () => dbState.customModels),
  getModelAliases: vi.fn(async () => dbState.modelAliases),
  setModelAlias: vi.fn(),
}));
vi.mock("@/lib/modelOverridesDb", () => ({
  getModelOverrides: vi.fn(async () => dbState.modelOverrides),
}));
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/deletedModelsDb", () => ({
  getDeletedModels: vi.fn(async () => ({})),
}));

const { GET: getOpencode, POST: postOpencode } = await import(
  "../../src/app/api/cli-tools/opencode-settings/route.js"
);
const { syncOpenCodeModelLimits } = await import(
  "../../src/app/api/cli-tools/opencode-settings/opencodeSync.js"
);
const { GET: getModelsRoute } = await import("../../src/app/api/models/route.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const XCI_NODE = "openai-compatible-chat-xci-0001";
const FGG_NODE = "openai-compatible-chat-fgg-0002";
const LAB_NODE = "openai-compatible-chat-lab-0003";
const AGR_NODE = "openai-compatible-responses-agr-0004";

const writtenModels = () => JSON.parse(fsMock.store).provider["9router"].models;

describe("opencode-settings context window resolution & precedence", () => {
  beforeEach(() => {
    fsMock.store = null;
    fsMock.writeFile.mockClear();
    setCatalogSource(null);
    dbState.providerNodes = [
      { id: XCI_NODE, type: "openai-compatible", name: "Xingchi", prefix: "xci" },
      { id: FGG_NODE, type: "openai-compatible", name: "FreeGG", prefix: "fgg" },
      { id: LAB_NODE, type: "openai-compatible", name: "ExLab", prefix: "lab" },
      { id: AGR_NODE, type: "openai-compatible", name: "Agent Router", prefix: "agr" },
    ];
    dbState.providerConnections = [
      { id: "c1", provider: XCI_NODE, isActive: true, providerSpecificData: { prefix: "xci", enabledModels: ["gpt-6.1-sol"] } },
      { id: "c2", provider: FGG_NODE, isActive: true, providerSpecificData: { prefix: "fgg", enabledModels: ["gpt-6.1-sol"] } },
      { id: "c3", provider: LAB_NODE, isActive: true, providerSpecificData: { prefix: "lab", enabledModels: ["deepseek-v4.1-flash-uncensored"] } },
      { id: "c4", provider: AGR_NODE, isActive: true, providerSpecificData: { prefix: "agr", enabledModels: ["gpt-6.2-sol"] } },
    ];
    dbState.combos = [];
    dbState.customModels = [];
    dbState.modelAliases = {};
    dbState.modelOverrides = {};
  });

  afterEach(() => {
    setCatalogSource(null);
  });

  it("writes general/pattern default limits instead of 200k for custom provider models", async () => {
    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: [
          "lab/deepseek-v4.1-flash-uncensored",
          "xci/gpt-6.1-sol",
          "fgg/gpt-6.1-sol",
          "agr/gpt-6.2-sol",
          "xci/unlisted-custom-model",
        ],
      }),
    });

    const models = writtenModels();
    expect(models["lab/deepseek-v4.1-flash-uncensored"].limit).toEqual({ context: 1000000, output: 128000 });
    expect(models["xci/gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 });
    expect(models["fgg/gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 });
    expect(models["agr/gpt-6.2-sol"].limit).toEqual({ context: 1050000, output: 128000 });
    // Truly unknown custom models fall back cleanly to 200k/64k floor.
    expect(models["xci/unlisted-custom-model"].limit).toEqual({ context: 200000, output: 64000 });
  });

  it("applies exact 3-tier order: 200k unknown < 9router default < user per-model override (e.g. gpt-6.1-sol 1.05M -> 600K)", async () => {
    // Tier 1 (unknown model) = 200k, Tier 2 (9Router default for gpt-6.1-sol) = 1.05M,
    // Tier 3 (user override on xci/gpt-6.1-sol = 600K) beats Tier 2 while fgg/gpt-6.1-sol keeps Tier 2.
    dbState.modelOverrides = {
      [XCI_NODE]: {
        "gpt-6.1-sol": { contextWindow: 600000 },
      },
    };

    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: [
          "xci/unknown-brand-new-model",
          "fgg/gpt-6.1-sol",
          "xci/gpt-6.1-sol",
        ],
      }),
    });

    const models = writtenModels();
    expect(models["xci/unknown-brand-new-model"].limit.context).toBe(200000);
    expect(models["fgg/gpt-6.1-sol"].limit.context).toBe(1050000);
    expect(models["xci/gpt-6.1-sol"].limit.context).toBe(600000);
  });

  it("enforces strict precedence: default < synced catalog < user per-model override", async () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => {
        if (provider === "xci" && model === "gpt-6.1-sol") {
          return { contextWindow: 400000, maxOutput: 65536 };
        }
        return null;
      },
    });

    // Without user override: synced catalog overrides generic 1.05M pattern for xci,
    // while fgg (no catalog entry) retains generic *gpt-6* 1.05M.
    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: ["xci/gpt-6.1-sol", "fgg/gpt-6.1-sol", "xci/unlisted-custom-model"],
      }),
    });
    expect(writtenModels()["xci/gpt-6.1-sol"].limit).toEqual({ context: 400000, output: 65536 });
    expect(writtenModels()["fgg/gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 });

    // With user per-model override saved under node id (including thinking-suffixed model key):
    // per-model override beats both generic default and synced catalog, scoped strictly to xci.
    dbState.modelOverrides = {
      [XCI_NODE]: {
        "gpt-6.1-sol": { contextWindow: 272000 },
        "unlisted-custom-model": { contextWindow: 512000 },
      },
    };
    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: [
          "xci/gpt-6.1-sol",
          "xci/gpt-6.1-sol(high)",
          "fgg/gpt-6.1-sol",
          "xci/unlisted-custom-model",
        ],
      }),
    });
    const afterOverride = writtenModels();
    expect(afterOverride["xci/gpt-6.1-sol"].limit).toEqual({ context: 272000, output: 65536 });
    expect(afterOverride["xci/gpt-6.1-sol(high)"].limit).toEqual({ context: 272000, output: 65536 });
    expect(afterOverride["fgg/gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 });
    expect(afterOverride["xci/unlisted-custom-model"].limit).toEqual({ context: 512000, output: 64000 });

    // GET opencode-settings surfaces live computed modelLimits matching precedence.
    const getRes = await getOpencode();
    const getJson = await getRes.json();
    expect(getJson.opencode.modelLimits["xci/gpt-6.1-sol"]).toEqual({ context: 272000, output: 65536 });
    expect(getJson.opencode.modelLimits["fgg/gpt-6.1-sol"]).toEqual({ context: 1050000, output: 128000 });

    // Clearing the user override reverts xci/unlisted-custom-model back to 200k and xci/gpt-6.1-sol to catalog 400k.
    dbState.modelOverrides = {};
    const changed = await syncOpenCodeModelLimits();
    expect(changed).toBe(true);
    expect(writtenModels()["xci/gpt-6.1-sol"].limit).toEqual({ context: 400000, output: 65536 });
    expect(writtenModels()["xci/unlisted-custom-model"].limit).toEqual({ context: 200000, output: 64000 });
  });

  it("prevents custom node prefixes from hijacking built-in provider aliases", async () => {
    dbState.providerNodes.push({
      id: "openai-compatible-chat-hijack",
      type: "openai-compatible",
      name: "Hijack",
      prefix: "cx",
    });
    dbState.modelOverrides = {
      "openai-compatible-chat-hijack": { "gpt-6.1-sol": { contextWindow: 999999 } },
    };

    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: ["cx/gpt-6.1-sol"],
      }),
    });

    // cx always resolves to Codex (272k), not the custom node override.
    expect(writtenModels()["cx/gpt-6.1-sol"].limit).toEqual({ context: 272000, output: 128000 });
  });

  it("resolves combos (including custom provider seats with overrides) in both opencode-settings and /v1/models", async () => {
    dbState.combos = [
      { name: "custom-combo", models: ["xci/gpt-6.1-sol", "lab/deepseek-v4.1-flash-uncensored"] },
      { name: "nested-combo", models: ["custom-combo"] },
    ];
    dbState.modelOverrides = {
      [XCI_NODE]: { "gpt-6.1-sol": { contextWindow: 128000 } },
    };

    await postOpencode({
      json: async () => ({
        baseUrl: "http://localhost:20128",
        models: ["nested-combo"],
      }),
    });
    expect(writtenModels()["nested-combo"].limit).toEqual({ context: 128000, output: 128000 });

    const v1Models = await buildModelsList(["llm"]);
    expect(v1Models.find((m) => m.id === "nested-combo")).toMatchObject({
      context_length: 128000,
      max_completion_tokens: 128000,
    });
  });

  it("syncOpenCodeModelLimits preserves user-edited name, modalities and variants and skips unconfigured files", async () => {
    expect(await syncOpenCodeModelLimits()).toBe(false);

    const customVariants = { high: { reasoningEffort: "high" } };
    fsMock.store = JSON.stringify({
      provider: {
        "9router": {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "http://localhost:20128/v1" },
          models: {
            "xci/gpt-6.1-sol": {
              name: "My Custom Sol Label",
              modalities: { input: ["text"], output: ["text"] },
              variants: customVariants,
            },
          },
        },
      },
    });
    dbState.modelOverrides = {
      [XCI_NODE]: { "gpt-6.1-sol": { contextWindow: 333000 } },
    };

    expect(await syncOpenCodeModelLimits()).toBe(true);
    expect(writtenModels()["xci/gpt-6.1-sol"]).toEqual({
      name: "My Custom Sol Label",
      limit: { context: 333000, output: 128000 },
      modalities: { input: ["text"], output: ["text"] },
      variants: customVariants,
    });

    // Second run with identical overrides is a no-op (does not rewrite file).
    fsMock.writeFile.mockClear();
    expect(await syncOpenCodeModelLimits()).toBe(false);
    expect(fsMock.writeFile).not.toHaveBeenCalled();
  });

  it("/api/models publishes custom node prefix routedModel and override precedence", async () => {
    dbState.customModels = [
      {
        providerAlias: XCI_NODE,
        id: "gpt-6.1-sol",
        type: "llm",
        name: "gpt-6.1-sol",
        caps: { vision: true, reasoning: true, contextWindow: 12345 },
      },
      {
        providerAlias: LAB_NODE,
        id: "deepseek-v4.1-flash-uncensored",
        type: "llm",
        name: "deepseek-v4.1-flash-uncensored",
      },
    ];
    dbState.modelOverrides = {
      [XCI_NODE]: { "gpt-6.1-sol": { contextWindow: 272000 } },
    };

    const res = await getModelsRoute();
    const { models } = await res.json();
    const xciEntry = models.find((m) => m.fullModel === `${XCI_NODE}/gpt-6.1-sol`);
    const labEntry = models.find((m) => m.fullModel === `${LAB_NODE}/deepseek-v4.1-flash-uncensored`);

    expect(xciEntry.routedModel).toBe("xci/gpt-6.1-sol");
    expect(xciEntry.caps.defaultContextWindow).toBe(1050000);
    expect(xciEntry.caps.contextWindow).toBe(272000);
    expect(labEntry.routedModel).toBe("lab/deepseek-v4.1-flash-uncensored");
    expect(labEntry.caps.contextWindow).toBe(1000000);
  });
});
