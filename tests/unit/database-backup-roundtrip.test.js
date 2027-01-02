import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const PEER_TOKEN = "roundtrip-peer-token";
const originalDataDir = process.env.DATA_DIR;
const originalPeerToken = process.env.NINEROUTER_PEER_TOKEN;
const originalNodeEnv = process.env.NODE_ENV;
const originalInitialPassword = process.env.INITIAL_PASSWORD;

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function resetDbSingletons() {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  delete global.__nineRouterSettingsCache;
  delete global.__nineRouterTranslationCache;
  vi.resetModules();
}

function makeRequest(urlPath, { method = "GET", headers = {}, body } = {}) {
  const h = new Headers({
    host: "localhost:20128",
    "x-9r-peer-token": PEER_TOKEN,
    "x-9r-real-ip": "127.0.0.1",
    ...headers,
  });
  const init = { method, headers: h };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (!h.has("content-type")) h.set("content-type", "application/json");
  }
  return new Request(`http://localhost:20128${urlPath}`, init);
}

describe("full database backup export/import roundtrip across machines", () => {
  const tempDirs = [];

  function createTempDataDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function bootAt(dataDir, initialPassword = "machine-password") {
    resetDbSingletons();
    process.env.DATA_DIR = dataDir;
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    process.env.NODE_ENV = "production";
    process.env.INITIAL_PASSWORD = initialPassword;

    const dbDriver = await import("@/lib/db/driver.js");
    const localDb = await import("@/lib/localDb");
    const disabledDb = await import("@/lib/disabledModelsDb");
    const deletedDb = await import("@/lib/deletedModelsDb");
    const overridesDb = await import("@/lib/modelOverridesDb");
    const databaseRoute = await import("@/app/api/settings/database/route.js");
    return {
      dbDriver,
      localDb,
      disabledDb,
      deletedDb,
      overridesDb,
      databaseRoute,
    };
  }

  beforeEach(() => {
    resetDbSingletons();
  });

  afterEach(() => {
    resetDbSingletons();
    restoreEnv("DATA_DIR", originalDataDir);
    restoreEnv("NINEROUTER_PEER_TOKEN", originalPeerToken);
    restoreEnv("NODE_ENV", originalNodeEnv);
    restoreEnv("INITIAL_PASSWORD", originalInitialPassword);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("exports from Machine A and imports 100% verbatim into Machine B (settings, custom providers, accounts, overrides/system prompts, disabled/deleted, keys/limits, pools, combos, MITM, pricing, kvExtra, translationCache, usageDaily)", async () => {
    const dirA = createTempDataDir("9router-machine-a-");
    const dirB = createTempDataDir("9router-machine-b-");

    // 1. Populate Machine A
    const machineA = await bootAt(dirA, "pass-machine-a");

    await machineA.localDb.updateSettings({
      requireLogin: false,
      requireApiKey: true,
      fallbackStrategy: "round-robin",
      comboStrategy: "weighted",
      enableObservability: false,
      enableRea: true,
      enableCaveman: true,
      enablePonytail: true,
      enableRtk: false,
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://127.0.0.1:7890",
      outboundNoProxy: "localhost,127.0.0.1",
      customPromptConfig: {
        active: "Work",
        presets: [
          {
            name: "Work",
            system: "Global concise prompt",
            pairs: [{ user: "ping", assistant: "pong" }],
          },
        ],
      },
      providerOverrides: {
        claude: { headers: { "X-Claude-Extra": "abc" } },
      },
      providerStrategies: {
        openai: { strategy: "round-robin" },
      },
      quotaVisibility: { codex: false },
      capacityAdapter: {
        vision: { enabled: true, roundRobin: true, models: ["openai/gpt-4o"] },
        pdf: { enabled: true, roundRobin: false, models: [] },
        audioInput: { enabled: false, roundRobin: false, models: [] },
        videoInput: { enabled: false, roundRobin: false, models: [] },
      },
      userMessageTranslation: {
        mode: "manual",
        engine: "bing",
        autoFallback: false,
        targetLang: "en",
        timeoutMs: 8500,
        providerEnabled: { "custom-node-1": true },
        benchmarks: [{ id: "bing", latencyMs: 120, success: true }],
        lastBenchmarkedAt: 1700000000000,
      },
    });

    const node1 = await machineA.localDb.createProviderNode({
      id: "openai-compatible-chat-custom-1",
      type: "openai-compatible",
      name: "Custom Node One",
      prefix: "c1",
      apiType: "chat",
      baseUrl: "https://api.one.example/v1",
      defaultEffort: "low",
      headers: { "X-Node": "one" },
      sortOrder: 0,
    });
    const node2 = await machineA.localDb.createProviderNode({
      id: "anthropic-compatible-custom-2",
      type: "anthropic-compatible",
      name: "Custom Node Two",
      prefix: "c2",
      apiType: "messages",
      baseUrl: "https://api.two.example/v1",
      defaultEffort: "high",
      sortOrder: 1,
    });

    const poolActive = await machineA.localDb.createProxyPool({
      name: "Corp Proxy",
      proxyUrl: "socks5://127.0.0.1:1080",
      noProxy: "internal.local",
      type: "socks5",
      isActive: true,
      strictProxy: true,
      testStatus: "active",
    });
    const poolInactive = await machineA.localDb.createProxyPool({
      name: "Backup Proxy",
      proxyUrl: "http://127.0.0.1:8888",
      isActive: false,
      strictProxy: false,
    });

    const connOAuth = await machineA.localDb.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "Work Claude",
      email: "work@example.com",
      accessToken: "access-oauth-123",
      refreshToken: "refresh-oauth-456",
      expiresAt: "2029-01-01T00:00:00.000Z",
      providerSpecificData: { orgId: "org-99", username: "workuser" },
      defaultModel: "claude-sonnet-4-6",
    });
    const connApiKey = await machineA.localDb.createProviderConnection({
      provider: node1.id,
      authType: "apikey",
      name: "Custom Key 1",
      apiKey: "sk-custom-secret-key",
      isActive: false,
      testStatus: "paused",
      providerSpecificData: { proxyPoolId: poolActive.id },
    });

    const apiKey1 = await machineA.localDb.createApiKey("Restricted Key", "machine-a-id", {
      limit: { type: "usd", value: 42.5, reset: "monthly" },
      expiresAt: "2028-06-15T12:00:00.000Z",
    });
    await machineA.localDb.updateApiKey(apiKey1.id, {
      note: "Team prod key",
      isActive: false,
      access: { restricted: true, allow: ["smart-combo", "claude/claude-sonnet-4-6"] },
    });

    const combo1 = await machineA.localDb.createCombo({
      name: "smart-combo",
      kind: "vision",
      models: [{ model: "claude/claude-sonnet-4-6", weight: 2 }],
    });

    await machineA.localDb.setModelAlias("fast-alias", "c1/gpt-4.1-mini");
    await machineA.localDb.addCustomModel({
      providerAlias: node1.id,
      id: "custom-model-a",
      type: "llm",
      name: "Custom Model A",
      caps: ["vision", "tools"],
      transport: "chat",
      upstreamModelId: "upstream-a-v2",
    });
    await machineA.localDb.addCustomModel({
      providerAlias: node2.id,
      id: "custom-img-b",
      type: "image",
      name: "Custom Image B",
    });
    await machineA.localDb.setMitmAliasAll("claude", { "claude-3-5-sonnet": "c1/custom-model-a" });
    await machineA.localDb.updatePricing({
      [node1.id]: { "custom-model-a": { input: 1.25, output: 5.5 } },
    });

    await machineA.overridesDb.setModelOverride(node1.id, "custom-model-a", {
      contextWindow: 600000,
      effort: "xhigh",
      accountIds: [connApiKey.id],
      customPromptEnabled: true,
      customPrompt: "Always respond with exact bullet points for custom-model-a.",
      translateToEnglish: "on",
    });
    await machineA.overridesDb.setModelOverride("claude", "claude-opus-4-6", {
      customPromptEnabled: true,
      customPrompt: "Inject system prompt for Opus",
      translateToEnglish: "off",
    });

    await machineA.disabledDb.disableModels("openai", ["gpt-4.1", "o3-mini"]);
    await machineA.deletedDb.deleteOfficialModels("claude", ["claude-3-5-haiku"]);

    const adapterA = await machineA.dbDriver.getAdapter();
    adapterA.run(
      `INSERT INTO kv(scope, key, value) VALUES('futureCustomScope', 'customKey1', ?)`,
      [JSON.stringify({ nested: true, items: [1, 2, 3] })]
    );

    const nowMs = Date.now();
    await machineA.localDb.setCachedTranslationsBatch(
      [
        {
          cacheKey: "k-valid-1",
          conversationId: "conv-1",
          targetLang: "en",
          engine: "bing",
          sourceLength: 12,
          translatedText: "Hello world",
        },
      ],
      { now: nowMs, ttlMs: 30 * 24 * 60 * 60 * 1000 }
    );
    adapterA.run(
      `INSERT INTO translationCache(cacheKey, conversationId, targetLang, engine, sourceLength, translatedText, createdAt, lastUsedAt, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["k-expired-1", "conv-old", "en", "bing", 5, "Old text", nowMs - 50000, nowMs - 50000, nowMs - 1000]
    );

    adapterA.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`,
      ["2026-12-20", JSON.stringify({ requests: 7, promptTokens: 1200, completionTokens: 340, cost: 0.42 })]
    );
    adapterA.run(
      `INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', '999') ON CONFLICT(key) DO UPDATE SET value = '999'`
    );

    // Export from Machine A via API route
    const exportRes = await machineA.databaseRoute.GET(
      makeRequest("/api/settings/database", { method: "GET" })
    );
    expect(exportRes.status).toBe(200);
    const backupPayload = await exportRes.json();

    expect(backupPayload.backupVersion).toBe(2);
    expect(backupPayload.modelOverrides[node1.id]["custom-model-a"]).toMatchObject({
      contextWindow: 600000,
      effort: "xhigh",
      accountIds: [connApiKey.id],
      customPromptEnabled: true,
      customPrompt: "Always respond with exact bullet points for custom-model-a.",
      translateToEnglish: "on",
    });
    expect(backupPayload.disabledModels.openai).toEqual(["gpt-4.1", "o3-mini"]);
    expect(backupPayload.deletedModels.claude).toEqual(["claude-3-5-haiku"]);
    expect(backupPayload.kvExtra.futureCustomScope.customKey1).toEqual({ nested: true, items: [1, 2, 3] });
    expect(backupPayload.translationCache).toHaveLength(1);
    expect(backupPayload.translationCache[0].cacheKey).toBe("k-valid-1");
    expect(backupPayload.usageDaily["2026-12-20"].requests).toBe(7);
    expect(backupPayload.totalRequestsLifetime).toBe(999);

    // 2. Boot fresh Machine B with conflicting stale data + warmed caches
    const machineB = await bootAt(dirB, "pass-machine-b");
    await machineB.localDb.updateSettings({ requireLogin: true, fallbackStrategy: "fill-first" });
    await machineB.localDb.updatePricing({ openai: { "gpt-stale-only": { input: 99, output: 99 } } });
    const warmedPricingBefore = await machineB.localDb.getPricing();
    expect(warmedPricingBefore.openai["gpt-stale-only"]).toEqual({ input: 99, output: 99 });
    await machineB.overridesDb.setModelOverride("stale-provider", "stale-model", {
      customPromptEnabled: true,
      customPrompt: "Stale prompt",
    });
    await machineB.disabledDb.disableModels("stale-provider", ["stale-disabled"]);
    await machineB.deletedDb.deleteOfficialModels("stale-provider", ["stale-deleted"]);

    // Import Machine A backup into Machine B via API route
    const importRes = await machineB.databaseRoute.POST(
      makeRequest("/api/settings/database", {
        method: "POST",
        body: { ...backupPayload, password: "pass-machine-b" },
      })
    );
    expect(importRes.status).toBe(200);
    expect((await importRes.json()).success).toBe(true);

    // 3. Assert EVERYTHING matches Machine A verbatim on Machine B
    const bSettings = await machineB.localDb.getSettings();
    expect(bSettings.requireLogin).toBe(false);
    expect(bSettings.fallbackStrategy).toBe("round-robin");
    expect(bSettings.comboStrategy).toBe("weighted");
    expect(bSettings.enableObservability).toBe(false);
    expect(bSettings.enableRea).toBe(true);
    expect(bSettings.enableCaveman).toBe(true);
    expect(bSettings.enablePonytail).toBe(true);
    expect(bSettings.outboundProxyEnabled).toBe(true);
    expect(bSettings.outboundProxyUrl).toBe("http://127.0.0.1:7890");
    expect(bSettings.outboundNoProxy).toBe("localhost,127.0.0.1");
    expect(bSettings.customPromptConfig).toEqual({
      active: "Work",
      presets: [{ name: "Work", system: "Global concise prompt", pairs: [{ user: "ping", assistant: "pong" }] }],
    });
    expect(bSettings.providerOverrides).toEqual({ claude: { headers: { "X-Claude-Extra": "abc" } } });
    expect(bSettings.providerStrategies).toEqual({ openai: { strategy: "round-robin" } });
    expect(bSettings.quotaVisibility).toEqual({ codex: false });
    expect(bSettings.capacityAdapter.vision.models).toEqual(["openai/gpt-4o"]);
    expect(bSettings.userMessageTranslation).toMatchObject({
      mode: "manual",
      engine: "bing",
      autoFallback: false,
      timeoutMs: 8500,
      providerEnabled: { "custom-node-1": true },
      benchmarks: [{ id: "bing", latencyMs: 120, success: true }],
      lastBenchmarkedAt: 1700000000000,
    });

    const bNodes = await machineB.localDb.getProviderNodes();
    expect(bNodes.map((n) => n.id)).toEqual([node1.id, node2.id]);
    expect(bNodes[0]).toMatchObject({
      id: node1.id,
      sortOrder: 0,
      defaultEffort: "low",
      headers: { "X-Node": "one" },
      baseUrl: "https://api.one.example/v1",
      prefix: "c1",
    });
    expect(bNodes[1]).toMatchObject({ id: node2.id, sortOrder: 1, defaultEffort: "high" });

    const bConns = await machineB.localDb.getProviderConnections();
    expect(bConns).toHaveLength(2);
    expect(bConns.find((c) => c.id === connOAuth.id)).toMatchObject({
      provider: "claude",
      accessToken: "access-oauth-123",
      refreshToken: "refresh-oauth-456",
      providerSpecificData: { orgId: "org-99", username: "workuser" },
      isActive: true,
    });
    expect(bConns.find((c) => c.id === connApiKey.id)).toMatchObject({
      provider: node1.id,
      apiKey: "sk-custom-secret-key",
      isActive: false,
      testStatus: "paused",
      providerSpecificData: { proxyPoolId: poolActive.id },
    });

    const bPools = await machineB.localDb.getProxyPools();
    expect(bPools).toHaveLength(2);
    expect(bPools.find((p) => p.id === poolActive.id)).toMatchObject({
      strictProxy: true,
      noProxy: "internal.local",
      isActive: true,
    });
    expect(bPools.find((p) => p.id === poolInactive.id).isActive).toBe(false);

    const bKey = await machineB.localDb.getApiKeyById(apiKey1.id);
    expect(bKey).toMatchObject({
      id: apiKey1.id,
      key: apiKey1.key,
      name: "Restricted Key",
      note: "Team prod key",
      isActive: false,
      access: { restricted: true, allow: ["smart-combo", "claude/claude-sonnet-4-6"] },
      limit: { type: "usd", value: 42.5, reset: "monthly" },
      expiresAt: "2028-06-15T12:00:00.000Z",
    });

    const bCombo = await machineB.localDb.getComboById(combo1.id);
    expect(bCombo).toMatchObject({
      name: "smart-combo",
      kind: "vision",
      models: [{ model: "claude/claude-sonnet-4-6", weight: 2 }],
    });

    expect(await machineB.localDb.getModelAliases()).toEqual({ "fast-alias": "c1/gpt-4.1-mini" });
    expect(await machineB.localDb.getCustomModels()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerAlias: node1.id,
          id: "custom-model-a",
          caps: ["vision", "tools"],
          transport: "chat",
          upstreamModelId: "upstream-a-v2",
        }),
        expect.objectContaining({ providerAlias: node2.id, id: "custom-img-b", type: "image" }),
      ])
    );

    expect(await machineB.localDb.getMitmAlias()).toEqual({
      claude: { "claude-3-5-sonnet": "c1/custom-model-a" },
    });
    const mitmDisk = JSON.parse(fs.readFileSync(path.join(dirB, "mitm", "aliases.json"), "utf8"));
    expect(mitmDisk).toEqual({ claude: { "claude-3-5-sonnet": "c1/custom-model-a" } });

    const bPricing = await machineB.localDb.getPricing();
    expect(bPricing.openai?.["gpt-stale-only"]).toBeUndefined();
    expect(bPricing[node1.id]["custom-model-a"]).toEqual({ input: 1.25, output: 5.5 });

    expect(await machineB.overridesDb.getModelOverride("stale-provider", "stale-model")).toBeNull();
    expect(await machineB.overridesDb.getModelOverride(node1.id, "custom-model-a")).toEqual({
      contextWindow: 600000,
      effort: "xhigh",
      accountIds: [connApiKey.id],
      customPromptEnabled: true,
      customPrompt: "Always respond with exact bullet points for custom-model-a.",
      translateToEnglish: "on",
    });
    expect(await machineB.overridesDb.getModelOverride("claude", "claude-opus-4-6")).toEqual({
      customPromptEnabled: true,
      customPrompt: "Inject system prompt for Opus",
      translateToEnglish: "off",
    });

    expect(await machineB.disabledDb.getDisabledModels()).toEqual({ openai: ["gpt-4.1", "o3-mini"] });
    expect(await machineB.deletedDb.getDeletedModels()).toEqual({ claude: ["claude-3-5-haiku"] });

    const adapterB = await machineB.dbDriver.getAdapter();
    const extraRow = adapterB.get(
      `SELECT value FROM kv WHERE scope = 'futureCustomScope' AND key = 'customKey1'`
    );
    expect(JSON.parse(extraRow.value)).toEqual({ nested: true, items: [1, 2, 3] });

    const cachedBatch = await machineB.localDb.getCachedTranslationsBatch(["k-valid-1", "k-expired-1"]);
    expect(cachedBatch.get("k-valid-1")?.translatedText).toBe("Hello world");
    expect(cachedBatch.has("k-expired-1")).toBe(false);

    const dailyRow = adapterB.get(`SELECT data FROM usageDaily WHERE dateKey = '2026-12-20'`);
    expect(JSON.parse(dailyRow.data).requests).toBe(7);
    const lifeRow = adapterB.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
    expect(lifeRow.value).toBe("999");

    // Re-export on Machine B and verify full parity on custom settings / overrides / keys
    const reExportB = await (
      await machineB.databaseRoute.GET(makeRequest("/api/settings/database", { method: "GET" }))
    ).json();
    expect(reExportB.modelOverrides).toEqual(backupPayload.modelOverrides);
    expect(reExportB.disabledModels).toEqual(backupPayload.disabledModels);
    expect(reExportB.deletedModels).toEqual(backupPayload.deletedModels);
    expect(reExportB.kvExtra).toEqual(backupPayload.kvExtra);
    expect(reExportB.apiKeys).toEqual(backupPayload.apiKeys);
    expect(reExportB.providerNodes).toEqual(backupPayload.providerNodes);
    expect(reExportB.providerConnections).toEqual(backupPayload.providerConnections);
    expect(reExportB.usageDaily).toEqual(backupPayload.usageDaily);
    expect(reExportB.totalRequestsLifetime).toBe(999);
  });

  it("supports legacy backups without new optional sections while preserving existing translationCache/usageDaily and rolls back atomically on invalid limit/access", async () => {
    const dir = createTempDataDir("9router-legacy-import-");
    const env = await bootAt(dir, "legacy-pass");

    await env.localDb.setCachedTranslationsBatch([
      { cacheKey: "keep-existing", targetLang: "en", translatedText: "Keep me", sourceLength: 7 },
    ]);
    const existingKey = await env.localDb.createApiKey("Original Key", "m-legacy");

    // Legacy backup payload without modelOverrides, disabledModels, deletedModels, kvExtra, translationCache, usageDaily
    const legacyPayload = {
      settings: { fallbackStrategy: "round-robin", requireLogin: false },
      providerConnections: [
        {
          id: "conn-p0",
          provider: "openai",
          authType: "apikey",
          apiKey: "sk-p0",
          priority: 0,
          isActive: false,
        },
      ],
      providerNodes: [],
      proxyPools: [],
      apiKeys: [
        {
          id: "key-legacy-1",
          key: "sk-legacy-imported",
          name: "Legacy Imported",
          machineId: "m-legacy",
          isActive: true,
        },
      ],
      combos: [],
      modelAliases: { aliasA: "openai/gpt-4o" },
      customModels: [],
      mitmAlias: {},
      pricing: {},
    };

    const legacyRes = await env.databaseRoute.POST(
      makeRequest("/api/settings/database", {
        method: "POST",
        headers: { "x-9r-password": "legacy-pass" },
        body: legacyPayload,
      })
    );
    expect(legacyRes.status).toBe(200);

    expect((await env.localDb.getSettings()).fallbackStrategy).toBe("round-robin");
    expect((await env.localDb.getProviderConnections())[0].priority).toBe(0);
    expect((await env.localDb.getProviderConnections())[0].isActive).toBe(false);
    expect((await env.localDb.getApiKeyById("key-legacy-1")).limit).toBeNull();
    expect((await env.localDb.getCachedTranslationsBatch(["keep-existing"])).get("keep-existing")?.translatedText).toBe("Keep me");
    expect(await env.localDb.getApiKeyById(existingKey.id)).toBeNull();

    // Invalid apiKey limit must fail with 400 and roll back completely
    const badRes = await env.databaseRoute.POST(
      makeRequest("/api/settings/database", {
        method: "POST",
        body: {
          ...legacyPayload,
          password: "legacy-pass",
          apiKeys: [
            {
              id: "key-bad-limit",
              key: "sk-bad",
              limit: { type: "invalid-type", value: -1, reset: "never" },
            },
          ],
        },
      })
    );
    expect(badRes.status).toBe(400);
    expect((await env.localDb.getApiKeyById("key-legacy-1"))?.key).toBe("sk-legacy-imported");
    expect(await env.localDb.getApiKeyById("key-bad-limit")).toBeNull();
  });

  it("never exports cloudflareApiKey or cloudflareEmail during database backup export", async () => {
    const dir = createTempDataDir("9router-cf-export-strip-");
    const env = await bootAt(dir, "export-pass");

    await env.localDb.updateSettings({
      cloudflareEmail: "secret-cf@example.com",
      cloudflareApiKey: "global-api-key-should-never-export",
      tunnelMode: "named",
      tunnelCustomDomain: "https://9r-abcd.qd.je",
    });

    const exportRes = await env.databaseRoute.GET(makeRequest("/api/settings/database"));
    expect(exportRes.status).toBe(200);
    const exported = await exportRes.json();

    expect(exported.settings.tunnelMode).toBe("named");
    expect(exported.settings.tunnelCustomDomain).toBe("https://9r-abcd.qd.je");
    expect(exported.settings.cloudflareApiKey).toBeUndefined();
    expect(exported.settings.cloudflareEmail).toBeUndefined();
    expect(Object.hasOwn(exported.settings, "cloudflareApiKey")).toBe(false);
    expect(Object.hasOwn(exported.settings, "cloudflareEmail")).toBe(false);
  });
});
