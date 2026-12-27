import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/deletedModelsDb", () => ({
  getDeletedModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/modelOverridesDb", () => ({
  getModelOverrides: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("/v1/models systemone kind", () => {
  it("hides decision-only models from the LLM list", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "opencode",
      isActive: true,
      providerSpecificData: {
        enabledModels: ["jev-1.13-free", "deepseek-v4.1-flash-free"],
      },
    }]);

    const ids = (await buildModelsList(["llm"])).map((model) => model.id);

    // /v1/chat/completions answers ModelProtocolUnsupported for this id; it is
    // reachable only through /v1/systemone and must not be offered as a chat model.
    expect(ids).not.toContain("oc/jev-1.13-free");
    expect(ids).toContain("oc/deepseek-v4.1-flash-free");
  });

  it("hides static systemone models from the LLM list without performing live fetches", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "opencode",
      isActive: true,
      providerSpecificData: {},
    }]);
    const fetchMock = vi.fn(async () => {
      throw new Error("should not auto-fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const ids = (await buildModelsList(["llm"])).map((model) => model.id);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(ids).not.toContain("oc/jev-1.13-free");
    expect(ids).toContain("oc/muse-spark-1.2-contributor-free");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
