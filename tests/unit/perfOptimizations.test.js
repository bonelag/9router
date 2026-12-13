import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCached,
  setCached,
  fetchCached,
  invalidateCache,
  __clearClientCacheForTests,
} from "@/shared/utils/clientCache.js";
import {
  findExecutableInPath,
  invalidateExecutableCache,
} from "@/lib/cliTools/executableLookup.js";

describe("clientCache", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    __clearClientCacheForTests();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it("reads synchronously after setCached and supports functional updaters", () => {
    globalThis.window = {};
    expect(getCached("/api/keys")).toBeUndefined();

    setCached("/api/keys", { keys: [{ id: "1", name: "first" }] });
    expect(getCached("/api/keys")).toEqual({ keys: [{ id: "1", name: "first" }] });

    setCached("/api/keys", (prev) => ({
      keys: [...(prev?.keys || []), { id: "2", name: "second" }],
    }));
    expect(getCached("/api/keys").keys).toHaveLength(2);
  });

  it("deduplicates concurrent in-flight fetchCached calls", async () => {
    globalThis.window = {};
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, calls };
    };

    const [a, b, c] = await Promise.all([
      fetchCached("/api/providers", fetcher),
      fetchCached("/api/providers", fetcher),
      fetchCached("/api/providers", fetcher),
    ]);

    expect(calls).toBe(1);
    expect(a).toEqual({ ok: true, calls: 1 });
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("invalidateCache scopes prefix matches without wiping sibling endpoints", () => {
    globalThis.window = {};
    setCached("/api/providers", { connections: [1] });
    setCached("/api/providers?active=1", { connections: [1] });
    setCached("/api/providers/openai", { connections: [1] });
    setCached("/api/provider-nodes", { nodes: ["n1"] });

    invalidateCache("/api/providers");

    expect(getCached("/api/providers")).toBeUndefined();
    expect(getCached("/api/providers?active=1")).toBeUndefined();
    expect(getCached("/api/providers/openai")).toBeUndefined();
    expect(getCached("/api/provider-nodes")).toEqual({ nodes: ["n1"] });
  });
});

describe("executableLookup", () => {
  const tempDirs = [];

  afterEach(() => {
    invalidateExecutableCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("finds executable on PATH without spawning subprocesses, caches hits, and respects invalidation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-bin-"));
    tempDirs.push(dir);
    const isWin = process.platform === "win32";
    const fileName = isWin ? "dummy9rcli.cmd" : "dummy9rcli";
    const fullPath = path.join(dir, fileName);
    fs.writeFileSync(fullPath, isWin ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });

    const found = await findExecutableInPath("dummy9rcli", {
      pathEnv: dir,
      includeNpmGlobal: false,
    });
    expect(found).toBeTruthy();
    expect(found.toLowerCase()).toBe(fullPath.toLowerCase());

    const missing = await findExecutableInPath("nonexistent-cli-xyz-9r", {
      pathEnv: dir,
      includeNpmGlobal: false,
    });
    expect(missing).toBeNull();

    // Remove binary: cached hit still resolves until cache invalidation
    fs.unlinkSync(fullPath);
    const cachedHit = await findExecutableInPath("dummy9rcli", {
      pathEnv: dir,
      includeNpmGlobal: false,
    });
    expect(cachedHit).toBeTruthy();

    invalidateExecutableCache("dummy9rcli");
    const afterInvalidation = await findExecutableInPath("dummy9rcli", {
      pathEnv: dir,
      includeNpmGlobal: false,
    });
    expect(afterInvalidation).toBeNull();
  });
});

describe("settingsRepo caching & invalidation", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("caches getSettings reads, updates cache on updateSettings, and clears on invalidateSettingsCache", async () => {
    let stored = { fallbackStrategy: "fill-first" };
    const getSpy = vi.fn(() => ({ data: JSON.stringify(stored) }));
    const runSpy = vi.fn((_sql, params) => {
      stored = JSON.parse(params[0]);
    });
    const fakeAdapter = {
      driver: "mock",
      get: getSpy,
      run: runSpy,
      transaction: (fn) => fn(),
    };

    vi.doMock("@/lib/db/driver.js", () => ({
      getAdapter: async () => fakeAdapter,
    }));

    const repo = await import("@/lib/db/repos/settingsRepo.js");
    repo.invalidateSettingsCache();

    const s1 = await repo.getSettings();
    const s2 = await repo.getSettings();
    expect(s1.fallbackStrategy).toBe("fill-first");
    expect(s2.fallbackStrategy).toBe("fill-first");
    expect(getSpy).toHaveBeenCalledTimes(1);

    const updated = await repo.updateSettings({ fallbackStrategy: "round-robin" });
    expect(updated.fallbackStrategy).toBe("round-robin");

    const s3 = await repo.getSettings();
    expect(s3.fallbackStrategy).toBe("round-robin");
    expect(getSpy).toHaveBeenCalledTimes(2); // 1 from initial read + 1 inside updateSettings tx

    // External DB write is invisible until invalidateSettingsCache()
    stored = { fallbackStrategy: "external-change" };
    expect((await repo.getSettings()).fallbackStrategy).toBe("round-robin");

    repo.invalidateSettingsCache();
    expect((await repo.getSettings()).fallbackStrategy).toBe("external-change");
    expect(getSpy).toHaveBeenCalledTimes(3);
  });
});

describe("i18n runtime caching & fast-path", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    vi.resetModules();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  });

  it("caches fetched non-English locale dictionaries and skips fetch for English", async () => {
    let localeValue = "en";
    globalThis.window = {
      localStorage: {
        getItem: () => localeValue,
        setItem: () => {},
      },
    };
    globalThis.document = { cookie: "", body: null };

    const fetchSpy = vi.fn(async () => ({
      json: async () => ({ Settings: "Cài đặt" }),
    }));
    globalThis.fetch = fetchSpy;

    const runtime = await import("@/i18n/runtime.js");
    runtime.__clearLocaleCacheForTests();

    await runtime.reloadTranslations();
    expect(runtime.translate("Settings")).toBe("Settings");
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    localeValue = "vi";
    await runtime.reloadTranslations();
    expect(runtime.translate("Settings")).toBe("Cài đặt");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Repeating reloadTranslations for cached locale does not refetch JSON
    await runtime.reloadTranslations();
    expect(runtime.translate("Settings")).toBe("Cài đặt");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
