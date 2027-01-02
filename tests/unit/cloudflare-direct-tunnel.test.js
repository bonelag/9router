import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stateStore = vi.hoisted(() => ({
  state: null,
  settings: {
    tunnelEnabled: false,
    tunnelUrl: "",
    tunnelMode: "quick",
    tunnelToken: "",
    tunnelCustomDomain: "",
  },
}));

const cloudflaredMocks = vi.hoisted(() => ({
  spawnCloudflared: vi.fn(),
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
  spawnCloudflared: cloudflaredMocks.spawnCloudflared,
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
  extractCloudflareTunnelToken,
  normalizeCustomDomainUrl,
} = await import("../../src/lib/tunnel/cloudflare/manager.js");

const SAMPLE_TOKEN = "eyJhIjoiYWJjZGVmMTIzNDU2Nzg5MCIsInQiOiJ0dW5uZWwtaWQtMSIsInMiOiJzZWNyZXQifQ==";

describe("Cloudflare direct & named tunnel (no abc-tunnel.us relay)", () => {
  let tmpDir;
  let fetchSpy;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cf-direct-"));
    process.env.DATA_DIR = tmpDir;
    stateStore.state = null;
    stateStore.settings = {
      tunnelEnabled: false,
      tunnelUrl: "",
      tunnelMode: "quick",
      tunnelToken: "",
      tunnelCustomDomain: "",
    };
    cloudflaredMocks.spawnCloudflared.mockReset();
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

  it("extracts raw tokens from direct pastes and full CLI commands", () => {
    expect(extractCloudflareTunnelToken(`  ${SAMPLE_TOKEN}  `)).toBe(SAMPLE_TOKEN);
    expect(extractCloudflareTunnelToken(`cloudflared.exe service install ${SAMPLE_TOKEN}`)).toBe(SAMPLE_TOKEN);
    expect(extractCloudflareTunnelToken(`cloudflared tunnel run --token=${SAMPLE_TOKEN}`)).toBe(SAMPLE_TOKEN);
    expect(extractCloudflareTunnelToken(`cloudflared tunnel run --token "${SAMPLE_TOKEN}"`)).toBe(SAMPLE_TOKEN);
    expect(extractCloudflareTunnelToken("too-short")).toBe("");
    expect(extractCloudflareTunnelToken("")).toBe("");
  });

  it("normalizes custom domain URLs to their HTTPS/HTTP origin", () => {
    expect(normalizeCustomDomainUrl("api.example.com")).toBe("https://api.example.com");
    expect(normalizeCustomDomainUrl("https://api.example.com/v1/")).toBe("https://api.example.com");
    expect(normalizeCustomDomainUrl("http://gw.example.org/chat")).toBe("http://gw.example.org");
    expect(normalizeCustomDomainUrl("localhost")).toBe("");
    expect(normalizeCustomDomainUrl("ftp://api.example.com")).toBe("");
    expect(normalizeCustomDomainUrl("")).toBe("");
  });

  it("enables Named Tunnel with token + custom domain and does not call spawnQuickTunnel", async () => {
    stateStore.state = { shortId: "tskeep0", tunnelUrl: null };
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    cloudflaredMocks.spawnCloudflared.mockResolvedValue({ pid: 2222 });
    healthMocks.waitForHealth.mockResolvedValue(true);

    const res = await enableTunnel(20128, {
      mode: "named",
      tunnelToken: `cloudflared.exe service install ${SAMPLE_TOKEN}`,
      customDomain: "api.my-domain.com/v1",
    });

    expect(res).toEqual({
      success: true,
      mode: "named",
      tunnelUrl: "https://api.my-domain.com",
      publicUrl: "https://api.my-domain.com",
      healthy: true,
      reachable: true,
    });
    expect(cloudflaredMocks.spawnCloudflared).toHaveBeenCalledWith(SAMPLE_TOKEN);
    expect(cloudflaredMocks.spawnQuickTunnel).not.toHaveBeenCalled();
    expect(stateStore.state).toEqual({
      shortId: "tskeep0",
      mode: "named",
      tunnelUrl: "https://api.my-domain.com",
    });
    expect(stateStore.settings).toMatchObject({
      tunnelEnabled: true,
      tunnelMode: "named",
      tunnelToken: SAMPLE_TOKEN,
      tunnelCustomDomain: "https://api.my-domain.com",
      tunnelUrl: "https://api.my-domain.com",
    });
  });

  it("auto-resumes Named Tunnel from stored settings when called with no options", async () => {
    stateStore.settings = {
      tunnelEnabled: true,
      tunnelUrl: "https://router.my-domain.com",
      tunnelMode: "named",
      tunnelToken: SAMPLE_TOKEN,
      tunnelCustomDomain: "https://router.my-domain.com",
    };
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    cloudflaredMocks.spawnCloudflared.mockResolvedValue({ pid: 2223 });
    healthMocks.waitForHealth.mockResolvedValue(true);

    const res = await enableTunnel();

    expect(res).toEqual({
      success: true,
      mode: "named",
      tunnelUrl: "https://router.my-domain.com",
      publicUrl: "https://router.my-domain.com",
      healthy: true,
      reachable: true,
    });
    expect(cloudflaredMocks.spawnCloudflared).toHaveBeenCalledWith(SAMPLE_TOKEN);
    expect(cloudflaredMocks.spawnQuickTunnel).not.toHaveBeenCalled();
  });

  it("rejects Named Tunnel with 400 error when token or domain is missing/invalid", async () => {
    await expect(
      enableTunnel(20128, { mode: "named", tunnelToken: "bad", customDomain: "api.example.com" }),
    ).rejects.toMatchObject({
      message: "Valid Cloudflare Tunnel token is required.",
      statusCode: 400,
    });

    await expect(
      enableTunnel(20128, { mode: "named", tunnelToken: SAMPLE_TOKEN, customDomain: "localhost" }),
    ).rejects.toMatchObject({
      message: "Valid custom domain (e.g. https://api.yourdomain.com) is required.",
      statusCode: 400,
    });
  });

  it("enables direct quick tunnel without abc-tunnel.us, preserves Tailscale shortId, and returns healthy=true", async () => {
    stateStore.state = { shortId: "tskeep1", tunnelUrl: null };
    const directUrl = "https://fast-direct-demo.trycloudflare.com";
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    cloudflaredMocks.spawnQuickTunnel.mockResolvedValue({ child: { pid: 999 }, tunnelUrl: directUrl });
    healthMocks.waitForHealth.mockResolvedValue(true);

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      mode: "quick",
      tunnelUrl: directUrl,
      publicUrl: directUrl,
      healthy: true,
      reachable: true,
    });
    expect(stateStore.state).toEqual({ shortId: "tskeep1", mode: "quick", tunnelUrl: directUrl });
    expect(stateStore.settings).toMatchObject({ tunnelEnabled: true, tunnelMode: "quick", tunnelUrl: directUrl });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(healthMocks.probeUrlAlive).not.toHaveBeenCalled();
  });

  it("returns healthy=false instead of throwing when health check times out while cloudflared stays alive", async () => {
    const directUrl = "https://slow-dns-demo.trycloudflare.com";
    cloudflaredMocks.isCloudflaredRunning
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    cloudflaredMocks.spawnQuickTunnel.mockResolvedValue({ child: { pid: 1001 }, tunnelUrl: directUrl });
    healthMocks.waitForHealth.mockRejectedValue(new Error("Health check timeout after 2500ms"));

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      mode: "quick",
      tunnelUrl: directUrl,
      publicUrl: directUrl,
      healthy: false,
      reachable: false,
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
    stateStore.state = { shortId: "tskeep2", mode: "quick", tunnelUrl: existingUrl };
    cloudflaredMocks.isCloudflaredRunning.mockReturnValue(true);
    healthMocks.probeUrlAlive.mockResolvedValue(true);

    const res = await enableTunnel(20128);

    expect(res).toEqual({
      success: true,
      mode: "quick",
      tunnelUrl: existingUrl,
      publicUrl: existingUrl,
      healthy: true,
      reachable: true,
      alreadyRunning: true,
    });
    expect(cloudflaredMocks.spawnQuickTunnel).not.toHaveBeenCalled();
    expect(cloudflaredMocks.killCloudflared).not.toHaveBeenCalled();
  });

  it("returns direct tunnelUrl as publicUrl in getTunnelStatus, checks reachability when running, and clears only tunnelUrl on disable", async () => {
    const existingUrl = "https://status-direct.trycloudflare.com";
    stateStore.state = { shortId: "tskeep3", mode: "quick", tunnelUrl: existingUrl };
    stateStore.settings = {
      tunnelEnabled: true,
      tunnelUrl: existingUrl,
      tunnelMode: "quick",
      tunnelToken: SAMPLE_TOKEN,
      tunnelCustomDomain: "https://api.example.com",
    };
    cloudflaredMocks.isCloudflaredRunning.mockReturnValue(true);
    healthMocks.probeUrlAlive.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const warmingStatus = await getTunnelStatus();
    expect(warmingStatus).toEqual({
      enabled: true,
      settingsEnabled: true,
      mode: "quick",
      customDomain: "https://api.example.com",
      tokenConfigured: true,
      cloudflareEmail: "",
      cloudflareApiKeyConfigured: false,
      tunnelUrl: existingUrl,
      publicUrl: existingUrl,
      running: true,
      reachable: false,
    });
    expect(warmingStatus.publicUrl).not.toContain("abc-tunnel.us");

    const readyStatus = await getTunnelStatus();
    expect(readyStatus).toEqual({
      enabled: true,
      settingsEnabled: true,
      mode: "quick",
      customDomain: "https://api.example.com",
      tokenConfigured: true,
      cloudflareEmail: "",
      cloudflareApiKeyConfigured: false,
      tunnelUrl: existingUrl,
      publicUrl: existingUrl,
      running: true,
      reachable: true,
    });

    // Cached once healthy: third call should not invoke probeUrlAlive again
    const cachedStatus = await getTunnelStatus();
    expect(cachedStatus.reachable).toBe(true);
    expect(healthMocks.probeUrlAlive).toHaveBeenCalledTimes(2);

    await disableTunnel();
    expect(stateStore.state).toEqual({ shortId: "tskeep3", mode: "quick", tunnelUrl: null });
    expect(stateStore.settings).toMatchObject({ tunnelEnabled: false, tunnelUrl: "", tunnelToken: SAMPLE_TOKEN });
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
