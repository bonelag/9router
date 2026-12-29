import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_MODELS } from "@/shared/constants/models";
import { buildBasicChatProviderGroups } from "@/shared/utils/basicChatModelCatalog";
import { buildModelGroups } from "@/shared/utils/selectableModels";
import { applyCodexModelMapping } from "@/lib/codexModelMapping";

const dbState = vi.hoisted(() => ({
  providerNodes: [],
  providerConnections: [],
  combos: [],
  customModels: [],
  modelAliases: {},
  modelOverrides: {},
  disabledModels: {},
  deletedModels: {},
  settings: { requireApiKey: false },
  apiKeys: [],
}));

const mocks = vi.hoisted(() => ({
  handleChatCore: vi.fn(),
  getProviderCredentials: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderNodes: vi.fn(async () => dbState.providerNodes),
  getProviderConnections: vi.fn(async (filter) => {
    let list = dbState.providerConnections;
    if (filter?.provider) list = list.filter((c) => c.provider === filter.provider);
    if (filter?.isActive !== undefined) {
      list = list.filter((c) => (c.isActive !== false) === filter.isActive);
    }
    return list;
  }),
  getCombos: vi.fn(async () => dbState.combos),
  getComboByName: vi.fn(async (name) => dbState.combos.find((c) => c.name === name) || null),
  getCustomModels: vi.fn(async () => dbState.customModels),
  getModelAliases: vi.fn(async () => dbState.modelAliases),
  getSettings: vi.fn(async () => dbState.settings),
  getProxyPools: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => true),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/db/index.js", () => ({
  getCombos: vi.fn(async () => dbState.combos),
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => dbState.disabledModels),
}));

vi.mock("@/lib/deletedModelsDb", () => ({
  getDeletedModels: vi.fn(async () => dbState.deletedModels),
}));

vi.mock("@/lib/modelOverridesDb", () => ({
  getModelOverrides: vi.fn(async () => dbState.modelOverrides),
  getModelOverride: vi.fn(async () => null),
}));

vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(async () => null),
  filterModelsListForKey: vi.fn((_ctx, models) => models),
  enforceKeyAccess: vi.fn(async () => null),
  filterAdapterModels: vi.fn(async (_ctx, models) => models),
}));

vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
}));

vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: vi.fn(async (_p, cred) => cred),
  updateProviderCredentials: vi.fn(),
}));

const { buildModelsList, GET: getV1Models } = await import("../../src/app/api/v1/models/route.js");
const { GET: getV1SingleModel } = await import("../../src/app/api/v1/models/[...model]/route.js");
const { GET: getV1BetaModels } = await import("../../src/app/api/v1beta/models/route.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");

const RV_NODE_ID = "openai-compatible-chat-726389bf-d352-41f7-bd7e-99859d45d996";
const EMPTY_COMPAT_ID = "openai-compatible-chat-empty-node-1";
const INACTIVE_COMPAT_ID = "openai-compatible-chat-inactive-node-1";

function setupNoAuthAllDisabled() {
  dbState.disabledModels = {
    oc: ["*"],
    "edge-tts": ["*"],
    "google-tts": ["*"],
    "local-device": ["*"],
    searxng: ["*"],
  };
}

describe("Strict Dashboard-authoritative model catalog policy", () => {
  let fetchSpy;

  beforeEach(() => {
    dbState.providerNodes = [];
    dbState.providerConnections = [];
    dbState.combos = [];
    dbState.customModels = [];
    dbState.modelAliases = {};
    dbState.modelOverrides = {};
    dbState.disabledModels = {};
    dbState.deletedModels = {};
    dbState.settings = { requireApiKey: false, codexModelMapping: {} };
    mocks.handleChatCore.mockReset();

    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`FORBIDDEN_AUTO_FETCH: ${typeof input === "string" ? input : input?.url}`);
    });
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it("never performs any upstream network fetch during /v1/models or /v1beta/models across built-in and custom providers", async () => {
    dbState.providerNodes = [
      { id: RV_NODE_ID, type: "openai-compatible", name: "River", prefix: "rv" },
      { id: EMPTY_COMPAT_ID, type: "openai-compatible", name: "Empty Compat", prefix: "empty" },
    ];
    dbState.providerConnections = [
      {
        id: "conn-rv",
        provider: RV_NODE_ID,
        isActive: true,
        apiKey: "sk-rv",
        providerSpecificData: { prefix: "rv", baseUrl: "https://river.example/v1" },
      },
      {
        id: "conn-empty",
        provider: EMPTY_COMPAT_ID,
        isActive: true,
        apiKey: "sk-empty",
        providerSpecificData: { prefix: "empty", baseUrl: "https://empty.example/v1" },
      },
      // Live-catalog built-in providers must NOT trigger any fetch during /v1/models either
      { id: "conn-codex", provider: "codex", isActive: true, accessToken: "tok-cx" },
      { id: "conn-claude", provider: "claude", isActive: true, accessToken: "tok-cc" },
      { id: "conn-kiro", provider: "kiro", isActive: true, accessToken: "tok-kr" },
      { id: "conn-qoder", provider: "qoder", isActive: true, accessToken: "tok-qd" },
      { id: "conn-github", provider: "github", isActive: true, accessToken: "tok-gh" },
      { id: "conn-cursor", provider: "cursor", isActive: true, accessToken: "tok-cu" },
      { id: "conn-zed", provider: "zed", isActive: true, accessToken: "tok-zd" },
      { id: "conn-cmc", provider: "commandcode", isActive: true, apiKey: "tok-cmc" },
      { id: "conn-mm", provider: "minimax", isActive: true, apiKey: "tok-mm" },
      { id: "conn-cb", provider: "codebuddy-cn", isActive: true, accessToken: "tok-cb" },
    ];
    dbState.customModels = [
      { providerAlias: RV_NODE_ID, id: "moonshotai/Kimi-K3.1-Pro", type: "llm" },
    ];

    const llmModels = await buildModelsList(["llm"]);
    const v1Res = await getV1Models(new Request("http://localhost/v1/models"));
    const v1Body = await v1Res.json();
    const v1betaRes = await getV1BetaModels(new Request("http://localhost/v1beta/models"));
    const v1betaBody = await v1betaRes.json();

    expect(v1Res.status).toBe(200);
    expect(v1betaRes.status).toBe(200);
    expect(v1Body.data.length).toBe(llmModels.length);
    expect(v1betaBody.models.some((m) => m.name === "models/rv/moonshotai/Kimi-K3.1-Pro")).toBe(true);
    expect(llmModels.some((m) => m.id.startsWith("empty/"))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces exact 1-to-1 parity between Dashboard custom models and /v1/models, /v1beta/models, and Basic Chat", async () => {
    setupNoAuthAllDisabled();
    dbState.providerNodes = [
      { id: RV_NODE_ID, type: "openai-compatible", name: "River", prefix: "rv" },
    ];
    dbState.providerConnections = [
      {
        id: "conn-rv",
        provider: RV_NODE_ID,
        isActive: true,
        apiKey: "sk-rv",
        providerSpecificData: { prefix: "rv", nodeName: "River", baseUrl: "https://river.example/v1" },
      },
    ];
    dbState.customModels = [
      { providerAlias: RV_NODE_ID, id: "moonshotai/Kimi-K3.1-Pro", type: "llm" },
      { providerAlias: RV_NODE_ID, id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", type: "llm" },
      { providerAlias: RV_NODE_ID, id: "zai-org/GLM-5.4", type: "llm" },
    ];

    const v1Res = await getV1Models(new Request("http://localhost/v1/models"));
    const v1Body = await v1Res.json();
    const ids = v1Body.data.map((m) => m.id).sort();

    expect(ids).toEqual([
      "rv/deepseek-ai/DeepSeek-V4.1-Flash-1214",
      "rv/moonshotai/Kimi-K3.1-Pro",
      "rv/zai-org/GLM-5.4",
    ]);
    expect(ids).not.toContain("rv/Qwen/Qwen3.5-9B");

    const basicChatGroups = buildBasicChatProviderGroups(dbState.providerConnections, v1Body.data);
    expect(basicChatGroups).toHaveLength(1);
    expect(basicChatGroups[0].models.map((m) => m.id).sort()).toEqual(ids);

    // Deleting a custom model removes it everywhere immediately
    dbState.customModels = dbState.customModels.filter((m) => m.id !== "zai-org/GLM-5.4");
    const afterDeleteRes = await getV1Models(new Request("http://localhost/v1/models"));
    const afterDeleteIds = (await afterDeleteRes.json()).data.map((m) => m.id).sort();
    expect(afterDeleteIds).toEqual([
      "rv/deepseek-ai/DeepSeek-V4.1-Flash-1214",
      "rv/moonshotai/Kimi-K3.1-Pro",
    ]);

    const deletedLookup = await getV1SingleModel(
      new Request("http://localhost/v1/models/rv/zai-org/GLM-5.4"),
      { params: Promise.resolve({ model: ["rv", "zai-org", "GLM-5.4"] }) },
    );
    expect(deletedLookup.status).toBe(404);

    const v1betaBody = await (await getV1BetaModels(new Request("http://localhost/v1beta/models"))).json();
    expect(v1betaBody.models.map((m) => m.name).sort()).toEqual([
      "models/rv/deepseek-ai/DeepSeek-V4.1-Flash-1214",
      "models/rv/moonshotai/Kimi-K3.1-Pro",
    ]);
  });

  it("never exposes unconnected, inactive, or codexModelMapping-injected models", async () => {
    setupNoAuthAllDisabled();
    dbState.providerNodes = [
      { id: INACTIVE_COMPAT_ID, type: "openai-compatible", name: "Inactive", prefix: "off" },
    ];
    // Scenario 1: zero connections at all
    dbState.providerConnections = [];
    dbState.customModels = [
      { providerAlias: INACTIVE_COMPAT_ID, id: "secret-model", type: "llm" },
    ];

    expect((await buildModelsList(["llm"])).length).toBe(0);
    expect((await (await getV1BetaModels(new Request("http://localhost/v1beta/models"))).json()).models).toEqual([]);

    // Scenario 2: all Codex & compatible connections are disabled (isActive: false),
    // AND settings.codexModelMapping has mappings configured.
    dbState.providerConnections = [
      { id: "cx-1", provider: "codex", isActive: false, accessToken: "tok-1" },
      { id: "cx-2", provider: "codex", isActive: false, accessToken: "tok-2" },
      {
        id: "off-1",
        provider: INACTIVE_COMPAT_ID,
        isActive: false,
        apiKey: "sk-off",
        providerSpecificData: { prefix: "off" },
      },
    ];
    dbState.settings = {
      requireApiKey: false,
      codexModelMapping: {
        "gpt-6.3-astra": "rv/zai-org/GLM-5.4",
        "gpt-6.2-sol": "rv/moonshotai/Kimi-K3.1-Pro",
      },
    };

    const models = await buildModelsList(["llm"]);
    expect(models).toEqual([]);

    const pickerGroups = buildModelGroups({
      connections: [],
      allConnections: dbState.providerConnections,
      providerNodes: dbState.providerNodes,
      customModels: dbState.customModels,
      disabledModels: dbState.disabledModels,
      deletedModels: dbState.deletedModels,
    });
    expect(Object.keys(pickerGroups)).toEqual([]);

    // Runtime Codex mapping helper itself must continue working when a client sends a mapped ID
    expect(applyCodexModelMapping("gpt-6.3-astra", dbState.settings.codexModelMapping)).toBe("rv/zai-org/GLM-5.4");
  });

  it("hides disabled and deleted models from every listing/picker while still allowing direct client calls to disabled models", async () => {
    setupNoAuthAllDisabled();
    dbState.providerNodes = [
      { id: RV_NODE_ID, type: "openai-compatible", name: "River", prefix: "rv" },
    ];
    dbState.providerConnections = [
      {
        id: "conn-rv",
        provider: RV_NODE_ID,
        isActive: true,
        apiKey: "sk-rv-live",
        providerSpecificData: { prefix: "rv", baseUrl: "https://river.example/v1" },
      },
      {
        id: "conn-codex",
        provider: "codex",
        isActive: true,
        accessToken: "tok-cx",
      },
    ];
    dbState.customModels = [
      { providerAlias: RV_NODE_ID, id: "moonshotai/Kimi-K3.1-Pro", type: "llm" },
      { providerAlias: RV_NODE_ID, id: "Qwen/Qwen3.5-9B", type: "llm" },
    ];
    dbState.disabledModels = {
      ...dbState.disabledModels,
      [RV_NODE_ID]: ["Qwen/Qwen3.5-9B"],
      cx: ["gpt-6.2-sol"],
    };
    dbState.deletedModels = {
      cx: ["gpt-6.1-sol", "gpt-6.3-astra"],
    };

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);
    expect(ids).toContain("rv/moonshotai/Kimi-K3.1-Pro");
    expect(ids).not.toContain("rv/Qwen/Qwen3.5-9B");
    expect(ids).not.toContain("cx/gpt-6.2-sol");
    expect(ids).not.toContain("cx/gpt-6.1-sol");
    expect(ids).not.toContain("cx/gpt-6.3-astra");

    const disabledLookup = await getV1SingleModel(
      new Request("http://localhost/v1/models/rv/Qwen/Qwen3.5-9B"),
      { params: Promise.resolve({ model: ["rv", "Qwen", "Qwen3.5-9B"] }) },
    );
    expect(disabledLookup.status).toBe(404);

    // Pickers (buildModelGroups / Basic Chat) also respect disabled & deleted & '*' wildcards
    const pickerGroups = buildModelGroups({
      connections: dbState.providerConnections,
      allConnections: dbState.providerConnections,
      providerNodes: dbState.providerNodes,
      customModels: dbState.customModels,
      disabledModels: dbState.disabledModels,
      deletedModels: dbState.deletedModels,
    });
    expect(pickerGroups[RV_NODE_ID].models.map((m) => m.id)).toEqual(["moonshotai/Kimi-K3.1-Pro"]);
    expect(pickerGroups.codex.models.some((m) => ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.3-astra"].includes(m.id))).toBe(false);

    // Direct client request targeting a disabled model ID MUST still execute
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: Response.json({ id: "chatcmpl-1", choices: [{ message: { role: "assistant", content: "ok" } }] }),
    });
    const chatRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "rv/Qwen/Qwen3.5-9B",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );
    expect(chatRes.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].modelInfo).toMatchObject({
      provider: RV_NODE_ID,
      model: "Qwen/Qwen3.5-9B",
    });

    // Wildcard '*' hides every model of an active provider (including custom models)
    dbState.deletedModels = { ...dbState.deletedModels, [RV_NODE_ID]: ["*"] };
    const afterWildcard = await buildModelsList(["llm"]);
    expect(afterWildcard.some((m) => m.id.startsWith("rv/"))).toBe(false);
    const wildcardPicker = buildModelGroups({
      connections: dbState.providerConnections,
      allConnections: dbState.providerConnections,
      providerNodes: dbState.providerNodes,
      customModels: dbState.customModels,
      disabledModels: dbState.disabledModels,
      deletedModels: dbState.deletedModels,
    });
    expect(wildcardPicker[RV_NODE_ID]).toBeUndefined();

    // Sanity check static oc ids exist for noAuth checks
    expect((PROVIDER_MODELS.oc || []).length).toBeGreaterThan(0);
  });

  it("enforces exact 1-to-1 parity between /v1/models and Basic Chat for enabled no-auth OpenCode models", async () => {
    dbState.disabledModels = {
      "edge-tts": ["*"],
      "google-tts": ["*"],
      "local-device": ["*"],
      searxng: ["*"],
      // Keep only deepseek-v4.1-flash-free enabled on opencode
      oc: [
        "muse-spark-1.2-contributor-free",
        "muse-spark-1.3-contributor-free",
        "union-alpha",
        "jev-1.13-free",
      ],
    };
    dbState.customModels = [
      { providerAlias: "oc", id: "deepseek-v4.1-flash-free", type: "llm" },
    ];

    // 1. Standalone (zero stored provider connections)
    const soloV1Body = await (await getV1Models(new Request("http://localhost/v1/models"))).json();
    expect(soloV1Body.data.map((m) => m.id)).toEqual(["oc/deepseek-v4.1-flash-free"]);

    const soloChatGroups = buildBasicChatProviderGroups(dbState.providerConnections, soloV1Body.data);
    expect(soloChatGroups).toHaveLength(1);
    expect(soloChatGroups[0].providerId).toBe("opencode");
    expect(soloChatGroups[0].models.map((m) => m.id)).toEqual(["oc/deepseek-v4.1-flash-free"]);

    // 2. Alongside custom provider connections
    dbState.providerNodes = [
      { id: RV_NODE_ID, type: "openai-compatible", name: "River", prefix: "rv" },
    ];
    dbState.providerConnections = [
      {
        id: "conn-rv",
        provider: RV_NODE_ID,
        isActive: true,
        apiKey: "sk-rv",
        providerSpecificData: { prefix: "rv", nodeName: "River", baseUrl: "https://river.example/v1" },
      },
    ];
    dbState.customModels.push({ providerAlias: RV_NODE_ID, id: "zai-org/GLM-5.4", type: "llm" });

    const mixedV1Body = await (await getV1Models(new Request("http://localhost/v1/models"))).json();
    expect(mixedV1Body.data.map((m) => m.id).sort()).toEqual([
      "oc/deepseek-v4.1-flash-free",
      "rv/zai-org/GLM-5.4",
    ]);

    const mixedChatGroups = buildBasicChatProviderGroups(dbState.providerConnections, mixedV1Body.data);
    expect(mixedChatGroups.flatMap((g) => g.models.map((m) => m.id)).sort()).toEqual([
      "oc/deepseek-v4.1-flash-free",
      "rv/zai-org/GLM-5.4",
    ]);

    // 3. Disabling oc/deepseek-v4.1-flash-free removes it from both /v1/models and Basic Chat
    dbState.disabledModels.oc.push("deepseek-v4.1-flash-free");
    const afterDisableV1Body = await (await getV1Models(new Request("http://localhost/v1/models"))).json();
    expect(afterDisableV1Body.data.map((m) => m.id)).toEqual(["rv/zai-org/GLM-5.4"]);

    const afterDisableChatGroups = buildBasicChatProviderGroups(dbState.providerConnections, afterDisableV1Body.data);
    expect(afterDisableChatGroups.flatMap((g) => g.models.map((m) => m.id))).toEqual([
      "rv/zai-org/GLM-5.4",
    ]);
  });

  it("enforces source-level regression guards so future merges cannot re-introduce auto-fetching", () => {
    const readRel = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

    const v1ModelsSrc = readRel("src/app/api/v1/models/route.js");
    expect(v1ModelsSrc).not.toContain("fetchCompatibleModelIds");
    expect(v1ModelsSrc).not.toContain("LIVE_MODEL_RESOLVERS");
    expect(v1ModelsSrc).not.toContain("readProviderCatalogs");
    expect(v1ModelsSrc).not.toContain("codexModelMapping");

    const v1betaSrc = readRel("src/app/api/v1beta/models/route.js");
    expect(v1betaSrc).toContain("buildModelsList");

    const instrSrc = readRel("src/instrumentation.js");
    expect(instrSrc).not.toContain("startProviderModelSync(");

    const providersRouteSrc = readRel("src/app/api/providers/route.js");
    expect(providersRouteSrc).not.toContain("readProviderCatalogs");

    const providerDetailSrc = readRel("src/app/(dashboard)/dashboard/providers/[id]/page.js");
    expect(providerDetailSrc).not.toContain("loadCatalog(");
    expect(providerDetailSrc).not.toContain("/api/providers/kilo/free-models");

    const basicChatSrc = readRel("src/app/(dashboard)/dashboard/basic-chat/BasicChatPageClient.js");
    expect(basicChatSrc).not.toContain("?include=models");
    expect(basicChatSrc).not.toContain("/api/providers/${");

    const modalSrc = readRel("src/shared/components/ModelSelectModal.js");
    expect(modalSrc).toContain("/api/models/deleted");
    expect(modalSrc).toContain("isModelSuppressed");
    expect(modalSrc).not.toContain("?include=models");
  });
});
