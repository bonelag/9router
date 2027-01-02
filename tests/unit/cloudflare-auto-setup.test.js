import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stateStore = vi.hoisted(() => ({
  settings: {
    cloudflareEmail: "",
    cloudflareApiKey: "",
    tunnelMode: "quick",
    tunnelToken: "",
    tunnelCustomDomain: "",
  },
}));

const enableTunnelMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ ...stateStore.settings })),
  updateSettings: vi.fn(async (patch) => {
    Object.assign(stateStore.settings, patch);
    return { ...stateStore.settings };
  }),
}));

vi.mock("../../src/lib/tunnel/cloudflare/manager.js", () => ({
  enableTunnel: enableTunnelMock,
}));

const {
  buildCloudflareHeaders,
  listCloudflareZones,
  pickShortestRandomZone,
  sanitizeSubdomainLabel,
  autoSetupCloudflareTunnel,
} = await import("../../src/lib/tunnel/cloudflare/autoSetup.js");

describe("Cloudflare Global API Key auto-setup", () => {
  let fetchSpy;

  beforeEach(() => {
    stateStore.settings = {
      cloudflareEmail: "",
      cloudflareApiKey: "",
      tunnelMode: "quick",
      tunnelToken: "",
      tunnelCustomDomain: "",
    };
    enableTunnelMock.mockReset();
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it("builds Global API Key headers when email is given and Bearer headers otherwise", () => {
    expect(buildCloudflareHeaders({ email: "user@example.com", apiKey: "global-key-123" })).toEqual({
      "X-Auth-Email": "user@example.com",
      "X-Auth-Key": "global-key-123",
      "Content-Type": "application/json",
    });

    expect(buildCloudflareHeaders({ email: "", apiKey: "bearer-tok-123" })).toEqual({
      Authorization: "Bearer bearer-tok-123",
      "Content-Type": "application/json",
    });

    expect(() => buildCloudflareHeaders({ email: "user@example.com", apiKey: "" })).toThrow(
      "Cloudflare Global API Key (or API Token) is required.",
    );
  });

  it("prioritizes the shortest domains when randomly selecting a zone", () => {
    const zones = [
      { id: "z-long", name: "superlongdomainname.com", accountId: "acc-1" },
      { id: "z-mid", name: "khogameapp.com", accountId: "acc-1" },
      { id: "z-short1", name: "qd.je", accountId: "acc-1" },
      { id: "z-short2", name: "ab.co", accountId: "acc-1" },
      { id: "z-near", name: "xyz1.io", accountId: "acc-1" }, // length 7 === min(5)+2
    ];

    expect(pickShortestRandomZone(zones, () => 0).id).toBe("z-short1");
    expect(pickShortestRandomZone(zones, () => 0.5).id).toBe("z-short2");
    expect(pickShortestRandomZone(zones, () => 0.99).id).toBe("z-near");
    expect(sanitizeSubdomainLabel("https://API.Sub_1.qd.je/v1", "qd.je")).toBe("api-sub-1");
  });

  it("scans zones, selects shortest random domain, creates tunnel, configures ingress, creates proxied CNAME, and enables Named Tunnel", async () => {
    const calls = [];
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
      const path = new URL(url).pathname + new URL(url).search;
      calls.push({ method: init.method || "GET", path, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });

      if (path.startsWith("/client/v4/zones?status=active")) {
        return Response.json({
          success: true,
          result: [
            { id: "z-long", name: "myverylongdomain.com", status: "active", account: { id: "acc-1", name: "Main" } },
            { id: "z-short", name: "qd.je", status: "active", account: { id: "acc-1", name: "Main" } },
          ],
          result_info: { total_pages: 1 },
        });
      }
      if (path.startsWith("/client/v4/zones/z-short/dns_records?")) {
        return Response.json({ success: true, result: [] });
      }
      if (path === "/client/v4/accounts/acc-1/cfd_tunnel" && init.method === "POST") {
        return Response.json({ success: true, result: { id: "tun-uuid-1", token: "eyJCreatedTunnelToken0123456789==" } });
      }
      if (path === "/client/v4/accounts/acc-1/cfd_tunnel/tun-uuid-1/configurations" && init.method === "PUT") {
        return Response.json({ success: true, result: {} });
      }
      if (path === "/client/v4/zones/z-short/dns_records" && init.method === "POST") {
        return Response.json({ success: true, result: { id: "dns-rec-1" } });
      }
      throw new Error(`Unexpected CF request: ${init.method || "GET"} ${path}`);
    });

    enableTunnelMock.mockResolvedValue({
      success: true,
      mode: "named",
      tunnelUrl: "https://generated.qd.je",
      publicUrl: "https://generated.qd.je",
      healthy: true,
      reachable: true,
    });

    const zones = await listCloudflareZones({ email: "owner@qd.je", apiKey: "cf-global-key" });
    expect(zones.map((z) => z.name)).toEqual(["qd.je", "myverylongdomain.com"]);

    const res = await autoSetupCloudflareTunnel({
      email: "owner@qd.je",
      apiKey: "cf-global-key",
      localPort: 20128,
    });

    expect(res.zoneId).toBe("z-short");
    expect(res.zoneName).toBe("qd.je");
    expect(res.hostname).toMatch(/^9r-[a-z0-9]{4}\.qd\.je$/);
    expect(res.tunnelId).toBe("tun-uuid-1");

    const ingressCall = calls.find((c) => c.path.endsWith("/configurations"));
    expect(ingressCall.body).toEqual({
      config: {
        ingress: [
          { hostname: res.hostname, service: "http://127.0.0.1:20128" },
          { service: "http_status:404" },
        ],
      },
    });

    const dnsCreateCall = calls.find((c) => c.method === "POST" && c.path === "/client/v4/zones/z-short/dns_records");
    expect(dnsCreateCall.body).toEqual({
      type: "CNAME",
      name: res.hostname,
      content: "tun-uuid-1.cfargotunnel.com",
      ttl: 1,
      proxied: true,
    });

    expect(stateStore.settings).toMatchObject({
      cloudflareEmail: "owner@qd.je",
      cloudflareApiKey: "cf-global-key",
      tunnelCloudflareZoneId: "z-short",
      tunnelCloudflareTunnelId: "tun-uuid-1",
    });

    expect(enableTunnelMock).toHaveBeenCalledWith(20128, {
      mode: "named",
      tunnelToken: "eyJCreatedTunnelToken0123456789==",
      customDomain: `https://${res.hostname}`,
    });
  });

  it("refuses to overwrite an existing non-CNAME DNS record when user specifies an occupied subdomain", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(url).pathname + new URL(url).search;
      if (path.startsWith("/client/v4/zones?status=active")) {
        return Response.json({
          success: true,
          result: [{ id: "z-short", name: "qd.je", status: "active", account: { id: "acc-1" } }],
          result_info: { total_pages: 1 },
        });
      }
      if (path.startsWith("/client/v4/zones/z-short/dns_records?name=jko.qd.je")) {
        return Response.json({
          success: true,
          result: [{ id: "dns-existing", type: "A", name: "jko.qd.je", content: "116.118.9.102" }],
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await expect(
      autoSetupCloudflareTunnel({
        email: "owner@qd.je",
        apiKey: "cf-global-key",
        zoneId: "z-short",
        subdomain: "jko",
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: "Hostname jko.qd.je already has an existing A record. Please choose a different subdomain.",
    });
    expect(enableTunnelMock).not.toHaveBeenCalled();
  });
});
