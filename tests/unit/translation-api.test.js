import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("translation settings, cache & overrides API routes", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let settingsRoute;
  let overridesRoute;
  let cacheRoute;
  let repo;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-tr-api-"));
    process.env.DATA_DIR = tempDir;
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterSettingsCache;
    delete global.__nineRouterTranslationCache;
    vi.resetModules();

    settingsRoute = await import("@/app/api/settings/route.js");
    overridesRoute = await import("@/app/api/models/overrides/route.js");
    cacheRoute = await import("@/app/api/settings/translation-cache/route.js");
    repo = await import("@/lib/db/repos/translationCacheRepo.js");
  });

  afterEach(() => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterSettingsCache;
    delete global.__nineRouterTranslationCache;
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("validates and merges userMessageTranslation settings via PATCH /api/settings", async () => {
    const getRes = await settingsRoute.GET();
    const initial = await getRes.json();
    expect(initial.userMessageTranslation).toEqual({
      mode: "auto",
      engine: "google_pa",
      autoFallback: true,
      targetLang: "en",
      timeoutMs: 6000,
      benchmarks: [],
      lastBenchmarkedAt: null,
      providerEnabled: {},
    });

    // Save benchmarks + custom provider enablement
    const patch1 = await settingsRoute.PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessageTranslation: {
            mode: "manual",
            engine: "microsoft",
            providerEnabled: { "openai-compatible-demo": true },
            benchmarks: [
              { id: "microsoft", name: "Microsoft Translator", latencyMs: 110, sample: "Hi", success: true, error: null },
            ],
            lastBenchmarkedAt: 1700000000000,
          },
        }),
      })
    );
    expect(patch1.status).toBe(200);
    const saved1 = await patch1.json();
    expect(saved1.userMessageTranslation.mode).toBe("manual");
    expect(saved1.userMessageTranslation.engine).toBe("microsoft");
    expect(saved1.userMessageTranslation.providerEnabled).toEqual({ "openai-compatible-demo": true });
    expect(saved1.userMessageTranslation.benchmarks).toHaveLength(1);

    // Partial update (switch back to auto) preserves benchmarks & providerEnabled
    const patch2 = await settingsRoute.PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessageTranslation: { mode: "auto" },
        }),
      })
    );
    expect(patch2.status).toBe(200);
    const saved2 = await patch2.json();
    expect(saved2.userMessageTranslation.mode).toBe("auto");
    expect(saved2.userMessageTranslation.benchmarks).toHaveLength(1);
    expect(saved2.userMessageTranslation.providerEnabled).toEqual({ "openai-compatible-demo": true });

    // Invalid engine rejected with 400
    const badRes = await settingsRoute.PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessageTranslation: { engine: "invalid_engine" },
        }),
      })
    );
    expect(badRes.status).toBe(400);
  });

  it("saves, validates, and clears per-model translateToEnglish overrides", async () => {
    const resOn = await overridesRoute.POST(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai-compatible-demo",
          modelId: "gpt-4o",
          translateToEnglish: "on",
        }),
      })
    );
    expect(resOn.status).toBe(200);
    expect((await resOn.json()).override).toEqual({ translateToEnglish: "on" });

    const resOff = await overridesRoute.POST(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai-compatible-demo",
          modelId: "gpt-4o",
          translateToEnglish: "off",
        }),
      })
    );
    expect(resOff.status).toBe(200);
    expect((await resOff.json()).override).toEqual({ translateToEnglish: "off" });

    const resBad = await overridesRoute.POST(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai-compatible-demo",
          modelId: "gpt-4o",
          translateToEnglish: "sometimes",
        }),
      })
    );
    expect(resBad.status).toBe(400);

    const resClear = await overridesRoute.POST(
      new Request("http://localhost/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: "openai-compatible-demo",
          modelId: "gpt-4o",
          translateToEnglish: null,
        }),
      })
    );
    expect(resClear.status).toBe(200);
    expect((await resClear.json()).override).toBeNull();
  });

  it("reports stats and clears translation cache via /api/settings/translation-cache", async () => {
    await repo.setCachedTranslationsBatch([
      {
        cacheKey: "en:test1",
        targetLang: "en",
        engine: "google_pa",
        sourceLength: 8,
        translatedText: "Hello",
      },
    ]);

    const getRes = await cacheRoute.GET();
    expect(getRes.status).toBe(200);
    const stats = await getRes.json();
    expect(stats.count).toBe(1);
    expect(stats.retentionDays).toBe(30);

    const delRes = await cacheRoute.DELETE();
    expect(delRes.status).toBe(200);
    const cleared = await delRes.json();
    expect(cleared.count).toBe(0);

    const afterRes = await cacheRoute.GET();
    expect((await afterRes.json()).count).toBe(0);
  });

  it("runs POST /api/settings/translation-benchmark and persists ranked results", async () => {
    const benchmarkRoute = await import("@/app/api/settings/translation-benchmark/route.js");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes("translate-pa.googleapis.com")) {
        return new Response(JSON.stringify([["Hello benchmark"]]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unavailable", { status: 503 });
    });

    try {
      const res = await benchmarkRoute.POST(
        new Request("http://localhost/api/settings/translation-benchmark", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Xin chào", targetLang: "en", timeoutMs: 2000 }),
        })
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.results).toHaveLength(10);
      expect(data.fastestEngine).toBe("google_pa");
      expect(typeof data.lastBenchmarkedAt).toBe("number");

      const settingsRes = await settingsRoute.GET();
      const settingsJson = await settingsRes.json();
      expect(settingsJson.userMessageTranslation.benchmarks).toHaveLength(10);
      expect(settingsJson.userMessageTranslation.lastBenchmarkedAt).toBe(data.lastBenchmarkedAt);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
