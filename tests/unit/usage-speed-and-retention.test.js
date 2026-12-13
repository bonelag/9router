import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  computeTokenSpeed,
  formatTokenSpeed,
  getGenerationDurationMs,
} from "../../open-sse/utils/tokenSpeed.js";
import { formatDoneLine } from "../../open-sse/handlers/chatCore/requestDetail.js";

describe("tokenSpeed & console DONE line formatting", () => {
  it("computes decode speed using total - ttft when ttft < total", () => {
    expect(getGenerationDurationMs({ ttft: 8000, total: 9000 })).toBe(1000);
    expect(computeTokenSpeed(80, { ttft: 8000, total: 9000 })).toBe(80);
    expect(formatTokenSpeed(80, { compact: true })).toBe("80tok/s");
    expect(formatTokenSpeed(80)).toBe("80 tok/s");
  });

  it("falls back to total latency when ttft is absent or equal to total", () => {
    expect(getGenerationDurationMs({ total: 2000 })).toBe(2000);
    expect(getGenerationDurationMs({ ttft: 2000, total: 2000 })).toBe(2000);
    expect(computeTokenSpeed(15, { total: 2000 })).toBe(7.5);
    expect(formatTokenSpeed(7.5)).toBe("7.5 tok/s");
    expect(formatTokenSpeed(7.5, { compact: true })).toBe("7.5tok/s");
  });

  it("returns null for non-positive tokens or duration", () => {
    expect(computeTokenSpeed(0, { total: 1000 })).toBeNull();
    expect(computeTokenSpeed(10, { total: 0 })).toBeNull();
    expect(formatTokenSpeed(0)).toBeNull();
    expect(formatTokenSpeed(null)).toBeNull();
  });

  it("appends SPEED XXtok/s to formatDoneLine when output tokens > 0", () => {
    const line = formatDoneLine({
      usage: { prompt_tokens: 6308, completion_tokens: 80 },
      latency: { ttft: 8312, total: 9312 },
    });
    expect(line).toBe("DONE 9312ms · TTFT 8312ms · IN 6308 · OUT 80 · SPEED 80tok/s");

    const zeroOut = formatDoneLine({
      usage: { prompt_tokens: 100, completion_tokens: 0 },
      latency: { ttft: 100, total: 200 },
    });
    expect(zeroOut).toBe("DONE 200ms · TTFT 100ms · IN 100 · OUT 0");
  });
});

describe("Usage speed persistence, 100k retention defaults, Details flush, and Clear All Stats", () => {
  const originalDataDir = process.env.DATA_DIR;
  const originalUsageMax = process.env.USAGE_HISTORY_MAX_RECORDS;
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-speed-ret-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.USAGE_HISTORY_MAX_RECORDS;
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global._recentRing;
    delete global._pendingRequests;
    delete global._lastErrorProvider;
    vi.resetModules();
  });

  afterEach(() => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global._recentRing;
    delete global._pendingRequests;
    delete global._lastErrorProvider;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalUsageMax === undefined) delete process.env.USAGE_HISTORY_MAX_RECORDS;
    else process.env.USAGE_HISTORY_MAX_RECORDS = originalUsageMax;
  });

  it("enables observability + 100k retention by default and flushes requestDetails newest-first on read", async () => {
    const db = await import("@/lib/db/index.js");
    await db.initDb();

    const settings = await db.getSettings();
    expect(settings.enableObservability).toBe(true);
    expect(settings.observabilityMaxRecords).toBe(100000);

    // Even with batchSize = 20 and 5000ms interval, getRequestDetails() flushes buffered writes immediately
    await db.saveRequestDetail({
      id: "detail-old",
      provider: "openai",
      model: "gpt-4o",
      timestamp: "2026-12-13T10:00:00.000Z",
      latency: { ttft: 500, total: 1500 },
      tokens: { prompt_tokens: 100, completion_tokens: 50 },
      request: { messages: [] },
      response: { content: "older" },
      status: "success",
    });
    await db.saveRequestDetail({
      id: "detail-new",
      provider: "openai",
      model: "gpt-4o",
      timestamp: "2026-12-13T10:05:00.000Z",
      latency: { ttft: 1000, total: 3000 },
      tokens: { prompt_tokens: 120, completion_tokens: 160 },
      request: { messages: [] },
      response: { content: "newer" },
      status: "success",
    });

    const page1 = await db.getRequestDetails({ page: 1, pageSize: 20 });
    expect(page1.pagination.totalItems).toBe(2);
    expect(page1.details.map((d) => d.id)).toEqual(["detail-new", "detail-old"]);
    expect(page1.details[0].speed).toBe(80);
    expect(page1.details[1].speed).toBe(50);

    // Prunes oldest records beyond observabilityMaxRecords
    await db.updateSettings({ observabilityMaxRecords: 3 });
    for (let i = 1; i <= 3; i++) {
      await db.saveRequestDetail({
        id: `detail-extra-${i}`,
        provider: "openai",
        model: "gpt-4o",
        timestamp: `2026-12-13T10:1${i}:00.000Z`,
        latency: { ttft: 100, total: 1100 },
        tokens: { prompt_tokens: 10, completion_tokens: 10 * i },
        request: { messages: [] },
        response: { content: `extra-${i}` },
        status: "success",
      });
    }

    const afterCap = await db.getRequestDetails({ page: 1, pageSize: 20 });
    expect(afterCap.pagination.totalItems).toBe(3);
    expect(afterCap.details.map((d) => d.id)).toEqual([
      "detail-extra-3",
      "detail-extra-2",
      "detail-extra-1",
    ]);
  });

  it("persists weighted token speed into stats and prunes usageHistory at limit + clears all via DELETE", async () => {
    process.env.USAGE_HISTORY_MAX_RECORDS = "3";
    const db = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { DELETE } = await import("@/app/api/usage/stats/route.js");
    await db.initDb();

    const now = Date.now();
    // 100 tok in 1000ms (100 tok/s) + 200 tok in 4000ms (50 tok/s) => weighted 300/5s = 60 tok/s
    // Plus 2 extra newer entries so total inserted = 5 and capped to newest 3
    const entries = [
      { ts: new Date(now - 5000).toISOString(), out: 50, latency: { ttft: 500, total: 1500 }, model: "m-old-1" },
      { ts: new Date(now - 4000).toISOString(), out: 50, latency: { ttft: 500, total: 1500 }, model: "m-old-2" },
      { ts: new Date(now - 3000).toISOString(), out: 100, latency: { ttft: 500, total: 1500 }, model: "gpt-6.3-astra" },
      { ts: new Date(now - 2000).toISOString(), out: 200, latency: { ttft: 1000, total: 5000 }, model: "gpt-6.3-astra" },
      { ts: new Date(now - 1000).toISOString(), out: 100, latency: { ttft: 500, total: 1500 }, model: "gpt-6.2-sol" },
    ];

    for (const e of entries) {
      await db.saveRequestUsage({
        provider: "codex",
        model: e.model,
        connectionId: "conn-1",
        timestamp: e.ts,
        tokens: { prompt_tokens: 1000, completion_tokens: e.out },
        latency: e.latency,
        status: "ok",
      });
    }

    const adapter = await getAdapter();
    const rows = adapter.all(`SELECT model FROM usageHistory ORDER BY timestamp DESC`);
    expect(rows.map((r) => r.model)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.3-astra"]);

    // Today stats (live usageHistory path): weighted speed for gpt-6.3-astra = (100+200)/(1s+4s) = 60 tok/s
    const todayStats = await db.getUsageStats("today");
    expect(todayStats.recentRequests[0].model).toBe("gpt-6.2-sol");
    expect(todayStats.recentRequests[0].speed).toBe(100);
    expect(todayStats.byModel["gpt-6.3-astra (codex)"].avgSpeed).toBe(60);
    expect(todayStats.byModel["gpt-6.2-sol (codex)"].avgSpeed).toBe(100);

    // All stats (dailySummary path): tracks all 5 aggregated entries before retention pruning:
    // total out = 50 + 50 + 100 + 200 + 100 = 500 tokens, total genMs = 1+1+1+4+1 = 8s => 62.5 tok/s
    const allStats = await db.getUsageStats("all");
    expect(allStats.byModel["gpt-6.3-astra (codex)"].avgSpeed).toBe(60);
    expect(allStats.avgSpeed).toBe(62.5);

    // Also add a requestDetail so we verify DELETE /api/usage/stats wipes both tables
    await db.saveRequestDetail({
      id: "detail-to-wipe",
      provider: "codex",
      model: "gpt-6.3-astra",
      tokens: { prompt_tokens: 1000, completion_tokens: 100 },
      latency: { ttft: 500, total: 1500 },
    });

    const delRes = await DELETE();
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });

    expect(adapter.get(`SELECT COUNT(*) as c FROM usageHistory`).c).toBe(0);
    expect(adapter.get(`SELECT COUNT(*) as c FROM usageDaily`).c).toBe(0);
    expect(adapter.get(`SELECT COUNT(*) as c FROM requestDetails`).c).toBe(0);
    expect(adapter.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`).value).toBe("0");

    const postClearStats = await db.getUsageStats("all");
    expect(postClearStats.totalRequests).toBe(0);
    expect(postClearStats.recentRequests).toEqual([]);
    expect((await db.getRequestDetails()).pagination.totalItems).toBe(0);
  });

  it("migration 002 upgrades legacy enableObservability=false and observabilityMaxRecords=1000 without touching unrelated settings", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [JSON.stringify({ enableObservability: false, observabilityMaxRecords: 1000, customKey: "keep" })]
    );
    db.run(`UPDATE _meta SET value = '1' WHERE key = 'schemaVersion'`);
    db.close?.();

    delete global._dbAdapter;
    vi.resetModules();

    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const db2 = await getAdapter2();
    const version = db2.get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`);
    expect(parseInt(version.value, 10)).toBe(2);

    const upgraded = JSON.parse(db2.get(`SELECT data FROM settings WHERE id = 1`).data);
    expect(upgraded).toEqual({
      enableObservability: true,
      observabilityMaxRecords: 100000,
      customKey: "keep",
    });
  });
});
