import { describe, it, expect } from "vitest";
import { createRequire } from "module";
import { PRAGMA_SQL } from "../../src/lib/db/schema.js";
import { computeInitialSyncDelay, SYNC_INTERVAL_MS } from "../../src/lib/modelCatalog/sync.js";
import { CATALOG_VERSION } from "../../open-sse/providers/catalogOverride.js";

const require = createRequire(import.meta.url);
const serverRuntime = require("../../cli/src/cli/utils/serverRuntime.js");
const sqliteRuntime = require("../../cli/hooks/sqliteRuntime.js");
const trayRuntime = require("../../cli/hooks/trayRuntime.js");
const launcherProcess = require("../../cli/src/cli/utils/launcherProcess.js");

describe("serverRuntime helpers", () => {
  it("detects headless Linux cleanly", () => {
    expect(serverRuntime.isHeadlessLinux("linux", {})).toBe(true);
    expect(serverRuntime.isHeadlessLinux("linux", { DISPLAY: ":0" })).toBe(false);
    expect(serverRuntime.isHeadlessLinux("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
    expect(serverRuntime.isHeadlessLinux("win32", {})).toBe(false);
    expect(serverRuntime.isHeadlessLinux("darwin", {})).toBe(false);
  });

  it("detects supervised process environments", () => {
    expect(serverRuntime.isSupervisedProcess({})).toBe(false);
    expect(serverRuntime.isSupervisedProcess({ INVOCATION_ID: "abc" })).toBe(true);
    expect(serverRuntime.isSupervisedProcess({ PM2_HOME: "/root/.pm2" })).toBe(true);
    expect(serverRuntime.isSupervisedProcess({ pm_id: "0" })).toBe(true);
    expect(serverRuntime.isSupervisedProcess({ NINEROUTER_FOREGROUND: "1" })).toBe(true);
  });

  it("resolves bounded heap sizes with env override", () => {
    const gib = 1024 * 1024 * 1024;
    expect(serverRuntime.resolveMaxOldSpaceMb({ env: {}, totalMemBytes: 2 * gib })).toBe(384);
    expect(serverRuntime.resolveMaxOldSpaceMb({ env: {}, totalMemBytes: 4 * gib })).toBe(512);
    expect(serverRuntime.resolveMaxOldSpaceMb({ env: { NINEROUTER_MAX_OLD_SPACE_SIZE: "256" }, totalMemBytes: 8 * gib })).toBe(256);
    expect(serverRuntime.resolveMaxOldSpaceMb({ env: { NINEROUTER_MAX_OLD_SPACE_SIZE: "64" }, totalMemBytes: 4 * gib })).toBe(512);
  });

  it("builds bounded Node args unless already supplied in NODE_OPTIONS", () => {
    const gib = 1024 * 1024 * 1024;
    expect(serverRuntime.buildServerNodeArgs("/app/custom-server.js", { env: {}, totalMemBytes: 4 * gib })).toEqual([
      "--max-old-space-size=512",
      "--max-semi-space-size=8",
      "/app/custom-server.js",
    ]);
    expect(
      serverRuntime.buildServerNodeArgs("/app/custom-server.js", {
        env: { NODE_OPTIONS: "--max-old-space-size=768" },
        totalMemBytes: 4 * gib,
      })
    ).toEqual([
      "--max-semi-space-size=8",
      "/app/custom-server.js",
    ]);
    expect(
      serverRuntime.buildServerNodeArgs("/app/custom-server.js", {
        env: { NODE_OPTIONS: "--max-old-space-size=300 --max-semi-space-size=16" },
        totalMemBytes: 4 * gib,
      })
    ).toEqual(["/app/custom-server.js"]);
  });

  it("caps MALLOC_ARENA_MAX on Linux while preserving explicit overrides", () => {
    const linuxEnv = serverRuntime.buildServerEnv(
      { PATH: "/usr/bin" },
      { port: 20128, host: "0.0.0.0", platform: "linux" }
    );
    expect(linuxEnv).toMatchObject({
      PORT: "20128",
      HOSTNAME: "0.0.0.0",
      NEXT_TELEMETRY_DISABLED: "1",
      MALLOC_ARENA_MAX: "2",
    });

    const overrideEnv = serverRuntime.buildServerEnv(
      { MALLOC_ARENA_MAX: "4", NEXT_TELEMETRY_DISABLED: "0" },
      { port: 3000, host: "127.0.0.1", platform: "linux" }
    );
    expect(overrideEnv.MALLOC_ARENA_MAX).toBe("4");
    expect(overrideEnv.NEXT_TELEMETRY_DISABLED).toBe("0");

    const winEnv = serverRuntime.buildServerEnv(
      {},
      { port: 20128, host: "0.0.0.0", platform: "win32" }
    );
    expect(winEnv.MALLOC_ARENA_MAX).toBeUndefined();
  });
});

describe("CLI hook and launcher optimizations", () => {
  it("skips better-sqlite3 install on Node >= 24", () => {
    expect(sqliteRuntime.shouldSkipBetterSqlite("24.22.2")).toBe(true);
    expect(sqliteRuntime.shouldSkipBetterSqlite("25.0.0")).toBe(true);
    expect(sqliteRuntime.shouldSkipBetterSqlite("22.14.0")).toBe(false);
  });

  it("exposes isHeadlessLinux on trayRuntime cleanly", () => {
    expect(trayRuntime.isHeadlessLinux("linux", {})).toBe(true);
    expect(trayRuntime.isHeadlessLinux("linux", { DISPLAY: ":1" })).toBe(false);
    expect(trayRuntime.isHeadlessLinux("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
    expect(trayRuntime.isHeadlessLinux("win32", {})).toBe(false);
    expect(trayRuntime.isHeadlessLinux("darwin", {})).toBe(false);
  });

  it("deduplicates PID kills when cliPid matches serverPid", () => {
    const killed = [];
    const result = launcherProcess.stopRecordedInstance(
      { cliPid: 4242, serverPid: 4242, exe: "node" },
      {
        selfPid: 9999,
        isAlive: () => true,
        matchesExe: () => true,
        killPid: (pid) => killed.push(pid),
      }
    );
    expect(killed).toEqual([4242]);
    expect(result).toEqual([4242]);
  });
});

describe("SQLite memory pragmas & model catalog startup sync deferral", () => {
  it("configures lean SQLite cache_size and mmap_size defaults", () => {
    expect(PRAGMA_SQL).toContain("PRAGMA cache_size = -8000;");
    expect(PRAGMA_SQL).toContain("PRAGMA mmap_size = 0;");
  });

  it("defers initial catalog sync when a fresh current-version catalog exists", () => {
    const now = 1_700_000_000_000;
    const oneHourAgo = now - 60 * 60 * 1000;
    const remaining = computeInitialSyncDelay({
      fileVersion: CATALOG_VERSION,
      lastSync: oneHourAgo,
      now,
    });
    expect(remaining).toBe(SYNC_INTERVAL_MS - 60 * 60 * 1000);

    expect(computeInitialSyncDelay({ fileVersion: null, lastSync: null, now })).toBe(60000);
    expect(computeInitialSyncDelay({ fileVersion: CATALOG_VERSION - 1, lastSync: oneHourAgo, now })).toBe(60000);
    expect(
      computeInitialSyncDelay({
        fileVersion: CATALOG_VERSION,
        lastSync: now - SYNC_INTERVAL_MS - 1000,
        now,
      })
    ).toBe(60000);
  });
});
