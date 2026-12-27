import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_MODELS } from "@/shared/constants/models";

const dbState = vi.hoisted(() => ({
  providerNodes: [],
  providerConnections: [],
  combos: [],
  customModels: [],
  modelAliases: {},
  modelOverrides: {},
  disabledModels: {},
  deletedModels: {},
  settings: {},
}));

vi.mock("@/lib/localDb", () => ({
  getProviderNodes: vi.fn(async () => dbState.providerNodes),
  getProviderConnections: vi.fn(async () => dbState.providerConnections),
  getCombos: vi.fn(async () => dbState.combos),
  getCustomModels: vi.fn(async () => dbState.customModels),
  getModelAliases: vi.fn(async () => dbState.modelAliases),
  getSettings: vi.fn(async () => dbState.settings),
}));

vi.mock("@/models", () => ({
  getProviderNodes: vi.fn(async () => dbState.providerNodes),
  getProviderConnections: vi.fn(async () => dbState.providerConnections),
  getCombos: vi.fn(async () => dbState.combos),
  getCustomModels: vi.fn(async () => dbState.customModels),
  getModelAliases: vi.fn(async () => dbState.modelAliases),
  setModelAlias: vi.fn(),
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => dbState.disabledModels),
}));

vi.mock("@/lib/deletedModelsDb", () => ({
  getDeletedModels: vi.fn(async () => dbState.deletedModels),
}));

vi.mock("@/lib/modelOverridesDb", () => ({
  getModelOverrides: vi.fn(async () => dbState.modelOverrides),
}));

vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(async () => null),
  filterModelsListForKey: vi.fn((_ctx, models) => models),
}));

const { buildModelsList, GET: getV1Models } = await import(
  "../../src/app/api/v1/models/route.js"
);
const { GET: getApiModels } = await import("../../src/app/api/models/route.js");

const OPENCODE_LIVE_PAYLOAD = {
  data: [
    { id: "big-pickle", name: "Big Pickle", limit: { context: 200000, output: 16384 } },
    { id: "hy4-flash-free", name: "HY4 Flash Free", limit: { context: 128000, output: 8192 } },
    { id: "muse-ember-1.1-free", name: "Muse Ember 1.1 Free", limit: { context: 128000, output: 8192 } },
    { id: "flint-v1.1-free", name: "Flint v1.1 Free", limit: { context: 128000, output: 8192 } },
    { id: "deepseek-v4-flash-free", name: "Dead DeepSeek Free", limit: { context: 128000, output: 8192 } },
  ],
};

const isOpencodeApiModel = (m) =>
  m.fullModel?.startsWith("oc/") ||
  m.routedModel?.startsWith("oc/") ||
  m.provider === "oc" ||
  m.provider === "opencode";

describe("/v1/models & /api/models suppression for OpenCode and providers", () => {
  let fetchSpy;

  beforeEach(() => {
    dbState.providerNodes = [];
    // Seed an active non-opencode connection so buildModelsList executes the active-connections
    // loop that auto-injects noAuth providers (opencode) and invokes LIVE_MODEL_RESOLVERS.opencode.
    dbState.providerConnections = [
      {
        id: "conn-openai",
        provider: "openai",
        isActive: true,
        apiKey: "sk-test",
        providerSpecificData: { enabledModels: ["gpt-4.1"] },
      },
    ];
    dbState.combos = [];
    dbState.customModels = [];
    dbState.modelAliases = {};
    dbState.modelOverrides = {};
    dbState.disabledModels = {};
    dbState.deletedModels = {};
    dbState.settings = {};

    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input?.url || "";
      if (url.includes("opencode.ai/zen/v1/models")) {
        return new Response(JSON.stringify(OPENCODE_LIVE_PAYLOAD), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it("excludes all oc/* models and skips live fetch when '*' wildcard is in disabledModels['oc']", async () => {
    dbState.disabledModels = { oc: ["*"] };
    dbState.customModels = [{ providerAlias: "oc", id: "muse-ember-1.1-free", type: "llm" }];

    // 1. Active connections loop (noAuth opencode auto-injected)
    const models = await buildModelsList(["llm"]);
    expect(models.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    const res = await getV1Models(new Request("http://localhost/v1/models"));
    const body = await res.json();
    expect(body.data.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    // 2. Empty connections static fallback
    dbState.providerConnections = [];
    const fallbackModels = await buildModelsList(["llm"]);
    expect(fallbackModels.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    const opencodeFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes("opencode.ai/zen/v1/models"));
    expect(opencodeFetches).toHaveLength(0);
  });

  it("excludes all oc/* models and skips live fetch when '*' wildcard is in deletedModels['oc'] or deletedModels['opencode']", async () => {
    dbState.deletedModels = { opencode: ["*"] };
    dbState.customModels = [{ providerAlias: "oc", id: "big-pickle", type: "llm" }];

    const models = await buildModelsList(["llm"]);
    expect(models.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    const apiRes = await getApiModels();
    const apiBody = await apiRes.json();
    expect(apiBody.models.filter(isOpencodeApiModel)).toEqual([]);

    const opencodeFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes("opencode.ai/zen/v1/models"));
    expect(opencodeFetches).toHaveLength(0);
  });

  it("excludes all oc/* models on legacy DB where all static opencode models are deleted/disabled without '*'", async () => {
    const staticOcIds = (PROVIDER_MODELS.oc || []).map((m) => m.id);
    expect(staticOcIds.length).toBeGreaterThan(0);

    dbState.deletedModels = { oc: staticOcIds };
    dbState.disabledModels = { oc: staticOcIds };
    dbState.customModels = [];

    const models = await buildModelsList(["llm"]);
    expect(models.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    const res = await getV1Models(new Request("http://localhost/v1/models"));
    const body = await res.json();
    expect(body.data.filter((m) => m.id.startsWith("oc/"))).toEqual([]);

    const opencodeFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes("opencode.ai/zen/v1/models"));
    expect(opencodeFetches).toHaveLength(0);
  });

  it("excludes individually disabled/deleted OpenCode models without auto-fetching while keeping enabled ones", async () => {
    dbState.disabledModels = { oc: ["big-pickle"] };
    dbState.deletedModels = { oc: ["hy4-flash-free"] };
    dbState.customModels = [
      { providerAlias: "oc", id: "big-pickle", type: "llm" },
      { providerAlias: "oc", id: "hy4-flash-free", type: "llm" },
      { providerAlias: "oc", id: "muse-ember-1.1-free", type: "llm" },
      { providerAlias: "oc", id: "flint-v1.1-free", type: "llm" },
    ];

    const models = await buildModelsList(["llm"]);
    const ocIds = models.filter((m) => m.id.startsWith("oc/")).map((m) => m.id);

    const opencodeFetches = fetchSpy.mock.calls.filter(([u]) => String(u).includes("opencode.ai/zen/v1/models"));
    expect(opencodeFetches).toHaveLength(0);

    expect(ocIds).not.toContain("oc/big-pickle");
    expect(ocIds).not.toContain("oc/hy4-flash-free");
    expect(ocIds).not.toContain("oc/deepseek-v4-flash-free");
    expect(ocIds).toContain("oc/muse-ember-1.1-free");
    expect(ocIds).toContain("oc/flint-v1.1-free");
  });

  it("never exposes suppressed models or '*' wildcarded non-opencode providers in /v1/models", async () => {
    dbState.providerConnections = [
      {
        id: "conn-openai",
        provider: "openai",
        isActive: true,
        apiKey: "sk-test",
        providerSpecificData: { enabledModels: ["gpt-4o", "gpt-4o-mini", "gpt-4.1"] },
      },
      {
        id: "conn-compat",
        provider: "openai-compatible-chat-custom1",
        isActive: true,
        apiKey: "sk-compat",
        providerSpecificData: { prefix: "mycompat" },
      },
    ];
    dbState.customModels = [
      { providerAlias: "openai-compatible-chat-custom1", id: "custom-llm", type: "llm" },
    ];
    dbState.disabledModels = {
      openai: ["gpt-4o"],
      "openai-compatible-chat-custom1": ["*"],
    };
    dbState.deletedModels = {
      openai: ["gpt-4o-mini"],
    };

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);

    expect(ids).not.toContain("openai/gpt-4o");
    expect(ids).not.toContain("openai/gpt-4o-mini");
    expect(ids).toContain("openai/gpt-4.1");
    expect(ids.filter((id) => id.startsWith("mycompat/"))).toEqual([]);
  });
});

describe("disabledModelsRepo & deletedModelsRepo wildcard '*' clearing", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-visibility-repo-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
  });

  afterEach(() => {
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("enableModels and restoreOfficialModels strip '*' wildcard while preserving other IDs", async () => {
    const {
      disableModels,
      enableModels,
      getDisabledByProvider,
    } = await import("../../src/lib/db/repos/disabledModelsRepo.js");
    const {
      deleteOfficialModels,
      restoreOfficialModels,
      getDeletedByProvider,
    } = await import("../../src/lib/db/repos/deletedModelsRepo.js");

    expect(await getDisabledByProvider("oc")).toEqual([]);
    expect(await getDeletedByProvider("oc")).toEqual([]);

    await disableModels("oc", ["*", "big-pickle", "hy4-flash-free"]);
    expect(await getDisabledByProvider("oc")).toEqual(["*", "big-pickle", "hy4-flash-free"]);

    await enableModels("oc", ["big-pickle"]);
    expect(await getDisabledByProvider("oc")).toEqual(["hy4-flash-free"]);

    await enableModels("oc", []);
    expect(await getDisabledByProvider("oc")).toEqual([]);

    await deleteOfficialModels("oc", ["*", "muse-ember-1.1-free", "flint-v1.1-free"]);
    expect(await getDeletedByProvider("oc")).toEqual(["*", "muse-ember-1.1-free", "flint-v1.1-free"]);

    await restoreOfficialModels("oc", ["muse-ember-1.1-free"]);
    expect(await getDeletedByProvider("oc")).toEqual(["flint-v1.1-free"]);

    await restoreOfficialModels("oc", []);
    expect(await getDeletedByProvider("oc")).toEqual([]);
  });
});
