import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stateStore = vi.hoisted(() => ({
  state: null,
  settings: { tunnelEnabled: false, tunnelUrl: "" },
}));

const cloudflaredMocks = vi.hoisted(() => ({
  spawnQuickTunnel: vi.fn(),
  killCloudflared: vi.fn(),
  isCloudflaredRunning: vi.fn(),
  setUnexpectedExitHandler: vi.fn(),
}));

const healthMocks = vi.hoisted(() => ({
  waitForHealth: vi.fn(),
  probeUrlAlive: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ ...stateStore.settings })),
  updateSettings: vi.fn(async (patch) => {
    Object.assign(stateStore.settings, patch);
    return { ...stateStore.settings };
  }),
}));

vi.mock("../../src/lib/tunnel/shared/state.js", () => ({
  TUNNEL_DIR: os.tmpdir(),
  ensureTunnelDir: vi.fn(),
  loadState: vi.fn(() => (stateStore.state ? { ...stateStore.state } : null)),
  saveState: vi.fn((next) => { stateStore.state = next ? { ...next } : null; }),
}));

vi.mock("../../src/lib/tunnel/cloudflare/pid.js", () => ({
  savePid: vi.fn(),
  loadPid: vi.fn(() => null),
  clearPid: vi.fn(() => false),
}));

vi.mock("../../src/lib/tunnel/cloudflare/cloudflared.js", () => ({
  spawnQuickTunnel: cloudflaredMocks.spawnQuickTunnel,
  killCloudflared: cloudflaredMocks.killCloudflared,
  isCloudflaredRunning: cloudflaredMocks.isCloudflaredRunning,
  setUnexpectedExitHandler: cloudflaredMocks.setUnexpectedExitHandler,
}));

vi.mock("../../src/lib/tunnel/cloudflare/healthCheck.js", () => ({
  waitForHealth: healthMocks.waitForHealth,
  probeUrlAlive: healthMocks.probeUrlAlive,
}));

const {
  enableTunnel,
  disableTunnel,
  getTunnelStatus,
} = await import("../../src/lib/tunnel/cloudflare/manager.js");

describe("Direct cloudflared tunnel (no abc-tunnel.us relay)", () => {
  let tmpDir;
  let fetchSpy;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cf-direct-"));
    process.env.DATA_DIR = tmpDir;
    stateStore.state = null;
    stateStore.settings = { tunnelEnabled: false, tunnelUrl: "" };
    cloudflaredMocks.spawnQuickTunnel.mockReset();
    cloudflaredMocks.killCloudflared.mockReset();
    cloudflaredMocks.isCloudflaredRunning.mockReset();
    cloudflaredMocks.setUnexpectedExitHandler.mockReset();
    healthMocks.waitForHealth.mockReset();
    healthMocks.probeUrlAlive.mockReset();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected relay fetch"));
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    delete process.env.DATA_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enables direct quick tunnel without abc-tunnel.us, preserves Tailscale shortId, and returns healthy=true", async () => {
    stateStore.state = { shortId: "tskeep1", tunnelUrl: null };
    const directUrl = "https://fast-direct-demo.trycloudflare.com";
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false) // initial reuse check
      .mockReturnValue(true);     // alive during health check
    cloudflaredMocks.spawnQuickTunnel.mockResolvedValue({ child: { pid: 999 }, tunnelUrl: directUrl });
    healthMocks.waitForHealth.mockResolvedValue(true);

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      tunnelUrl: directUrl,
      publicUrl: directUrl,
      healthy: true,
    });
    expect(stateStore.state).toEqual({ shortId: "tskeep1", tunnelUrl: directUrl });
    expect(stateStore.settings).toEqual({ tunnelEnabled: true, tunnelUrl: directUrl });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(healthMocks.probeUrlAlive).not.toHaveBeenCalled();
  });

  it("returns healthy=false instead of throwing when health check times out while cloudflared stays alive", async () => {
    const directUrl = "https://slow-dns-demo.trycloudflare.com";
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    cloudflaredMocks.spawnQuickTunnel.mockResolvedValue({ child: { pid: 1001 }, tunnelUrl: directUrl });
    healthMocks.waitForHealth.mockRejectedValue(new Error("Health check timeout after 12000ms"));

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      tunnelUrl: directUrl,
      publicUrl: directUrl,
      healthy: false,
    });
    expect(stateStore.settings.tunnelUrl).toBe(directUrl);
  });

  it("throws when cloudflared exits while waiting for health", async () => {
    const directUrl = "https://dead-child-demo.trycloudflare.com";
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(false);
    cloudflaredMocks.spawnQuickTunnel.mockResolvedValue({ child: { pid: 1002 }, tunnelUrl: directUrl });
    healthMocks.waitForHealth.mockRejectedValue(new Error("cloudflared exited before tunnel became reachable"));

    await expect(enableTunnel(20128)).rejects.toThrow("cloudflared exited before tunnel became reachable");
  });

  it("reuses an already-running healthy direct tunnel without respawning", async () => {
    const existingUrl = "https://already-up.trycloudflare.com";
    stateStore.state = { shortId: "tskeep2", tunnelUrl: existingUrl };
    cloudflaredMocks.isCloudflaredRunning.mockReturnValue(true);
    healthMocks.probeUrlAlive.mockResolvedValue(true);

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      tunnelUrl: existingUrl,
      publicUrl: existingUrl,
      healthy: true,
      alreadyRunning: true,
    });
    expect(cloudflaredMocks.spawnQuickTunnel).not.toHaveBeenCalled();
    expect(cloudflaredMocks.killCloudflared).not.toHaveBeenCalled();
  });

  it("returns direct tunnelUrl as publicUrl in getTunnelStatus and clears only tunnelUrl on disable", async () => {
    const existingUrl = "https://status-direct.trycloudflare.com";
    stateStore.state = { shortId: "tskeep3", tunnelUrl: existingUrl };
    stateStore.settings = { tunnelEnabled: true, tunnelUrl: existingUrl };
    cloudflaredMocks.isCloudflaredRunning.mockReturnValue(true);

    const status = await getTunnelStatus();
    expect(status).toEqual({
      enabled: true,
      settingsEnabled: true,
      tunnelUrl: existingUrl,
      publicUrl: existingUrl,
      running: true,
    });
    expect(status.publicUrl).not.toContain("abc-tunnel.us");

    await disableTunnel();
    expect(stateStore.state).toEqual({ shortId: "tskeep3", tunnelUrl: null });
    expect(stateStore.settings).toEqual({ tunnelEnabled: false, tunnelUrl: "" });
  });

  it("has no artificial 8s delay or abc-tunnel.us references in tunnel sources", () => {
    const readRel = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
    const enableRouteSrc = readRel("src/app/api/tunnel/enable/route.js");
    const managerSrc = readRel("src/lib/tunnel/cloudflare/manager.js");
    const configSrc = readRel("src/lib/tunnel/cloudflare/config.js");

    expect(enableRouteSrc).not.toContain("DNS_WARMUP_DELAY_MS");
    expect(enableRouteSrc).not.toContain("setTimeout");
    expect(managerSrc).not.toContain("abc-tunnel.us");
    expect(configSrc).not.toContain("abc-tunnel.us");
  });
});
