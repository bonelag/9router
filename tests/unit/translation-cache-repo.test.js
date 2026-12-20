import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("translationCacheRepo (30-day TTL SQLite + RAM cache)", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let repo;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-tr-cache-"));
    process.env.DATA_DIR = tempDir;
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterTranslationCache;
    vi.resetModules();
    repo = await import("@/lib/db/repos/translationCacheRepo.js");
  });

  afterEach(() => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterTranslationCache;
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("persists entries to SQLite, hits RAM LRU, and reloads across RAM resets", async () => {
    const t0 = 1_700_000_000_000;
    await repo.setCachedTranslationsBatch(
      [
        {
          cacheKey: "en:abc",
          conversationId: "sess-1",
          targetLang: "en",
          engine: "google_pa",
          sourceLength: 10,
          translatedText: "Hello cache",
        },
      ],
      { now: t0 }
    );

    const ramHit = await repo.getCachedTranslationsBatch(["en:abc"], { now: t0 + 1000 });
    expect(ramHit.get("en:abc")?.translatedText).toBe("Hello cache");

    // Wipe RAM LRU -> must seamlessly reload from SQLite
    repo.resetTranslationCacheMemory();
    const sqliteHit = await repo.getCachedTranslationsBatch(["en:abc"], { now: t0 + 2000 });
    expect(sqliteHit.get("en:abc")?.translatedText).toBe("Hello cache");
    expect(sqliteHit.get("en:abc")?.engine).toBe("google_pa");

    const stats = await repo.getTranslationCacheStats({ now: t0 + 2000 });
    expect(stats.count).toBe(1);
    expect(stats.retentionDays).toBe(30);
    expect(stats.totalBytes).toBeGreaterThan(0);
  });

  it("expires entries after 30 days and prunes stale rows", async () => {
    const t0 = 1_700_000_000_000;
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;

    await repo.setCachedTranslationsBatch(
      [
        {
          cacheKey: "en:old",
          targetLang: "en",
          engine: "microsoft",
          sourceLength: 5,
          translatedText: "Old text",
        },
        {
          cacheKey: "en:active",
          targetLang: "en",
          engine: "microsoft",
          sourceLength: 6,
          translatedText: "Active text",
        },
      ],
      { now: t0 }
    );

    // Touch "en:active" at day 20 -> renews its 30-day TTL until day 50!
    const day20 = t0 + 20 * 24 * 60 * 60 * 1000;
    const touched = await repo.getCachedTranslationsBatch(["en:active"], { now: day20 });
    expect(touched.get("en:active")?.translatedText).toBe("Active text");

    // At day 31: "en:old" is expired, "en:active" is still valid.
    // First test explicit pruneExpiredTranslationCache after short-lived entry added:
    await repo.setCachedTranslationsBatch(
      [
        {
          cacheKey: "en:short",
          targetLang: "en",
          engine: "microsoft",
          sourceLength: 5,
          translatedText: "Short text",
        },
      ],
      { now: day20, ttlMs: 1000 }
    );
    const explicitPruned = await repo.pruneExpiredTranslationCache({ now: day20 + 2000 });
    expect(explicitPruned).toBe(1);

    // Next batch lookup at day 31 auto-prunes "en:old" while keeping renewed "en:active"
    const day31 = t0 + thirtyDays + 24 * 60 * 60 * 1000;
    const lookup = await repo.getCachedTranslationsBatch(["en:old", "en:active"], { now: day31 });
    expect(lookup.has("en:old")).toBe(false);
    expect(lookup.get("en:active")?.translatedText).toBe("Active text");

    const stats = await repo.getTranslationCacheStats({ now: day31 });
    expect(stats.count).toBe(1);

    await repo.clearTranslationCache();
    const afterClear = await repo.getTranslationCacheStats({ now: day31 });
    expect(afterClear.count).toBe(0);
  });
});
