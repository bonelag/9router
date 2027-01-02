import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const PEER_TOKEN = "peer-token-fixture";
const originalNodeEnv = process.env.NODE_ENV;
const originalPeerToken = process.env.NINEROUTER_PEER_TOKEN;
const originalDataDir = process.env.DATA_DIR;
const originalInitialPassword = process.env.INITIAL_PASSWORD;

function restoreEnv(name, originalValue) {
  if (originalValue === undefined) delete process.env[name];
  else process.env[name] = originalValue;
}

describe("dashboardGuard /api/settings/database auth (middleware proxy)", () => {
  const mocks = {
    nextResponse: Symbol("next"),
    jsonResponse: vi.fn((body, init) => ({
      status: init?.status || 200,
      body,
    })),
    getSettings: vi.fn(),
    validateApiKey: vi.fn(),
    getConsistentMachineId: vi.fn(),
    verifyDashboardAuthToken: vi.fn(),
  };

  let proxy;

  function makeGuardRequest(pathname, headers = {}, { method, authToken } = {}) {
    return {
      method,
      nextUrl: {
        pathname,
        searchParams: new URL(`http://localhost${pathname}`).searchParams,
      },
      headers: new Headers(headers),
      cookies: {
        get: vi.fn((name) => (name === "auth_token" && authToken ? { value: authToken } : undefined)),
      },
      url: `http://localhost${pathname}`,
    };
  }

  function makeLocalGuardRequest(pathname, headers = {}, options = {}) {
    return makeGuardRequest(
      pathname,
      {
        "x-9r-peer-token": PEER_TOKEN,
        "x-9r-real-ip": "127.0.0.1",
        host: "localhost:20128",
        ...headers,
      },
      options
    );
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    process.env.NODE_ENV = "production";

    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);

    vi.doMock("next/server", () => ({
      NextResponse: {
        next: vi.fn(() => mocks.nextResponse),
        json: mocks.jsonResponse,
        redirect: vi.fn((url) => ({ status: 307, url })),
      },
    }));
    vi.doMock("@/lib/localDb", () => ({
      getSettings: mocks.getSettings,
      validateApiKey: mocks.validateApiKey,
    }));
    vi.doMock("@/shared/utils/machineId", () => ({
      getConsistentMachineId: mocks.getConsistentMachineId,
    }));
    vi.doMock("@/lib/auth/dashboardSession", () => ({
      verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
    }));

    ({ proxy } = await import("../../src/dashboardGuard.js"));
  });

  afterEach(() => {
    vi.doUnmock("next/server");
    vi.doUnmock("@/lib/localDb");
    vi.doUnmock("@/shared/utils/machineId");
    vi.doUnmock("@/lib/auth/dashboardSession");
    vi.resetModules();
    restoreEnv("NODE_ENV", originalNodeEnv);
    restoreEnv("NINEROUTER_PEER_TOKEN", originalPeerToken);
  });

  it("allows GET /api/settings/database when requireLogin is false even from remote", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const res = await proxy(
      makeGuardRequest("/api/settings/database", { host: "router.example.com" }, { method: "GET" })
    );

    expect(res).toBe(mocks.nextResponse);
  });

  it("allows GET /api/settings/database when logged in with valid auth_token on remote", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);

    const res = await proxy(
      makeGuardRequest(
        "/api/settings/database",
        { host: "router.example.com" },
        { method: "GET", authToken: "valid-jwt" }
      )
    );

    expect(res).toBe(mocks.nextResponse);
    expect(mocks.verifyDashboardAuthToken).toHaveBeenCalledWith("valid-jwt");
  });

  it("allows GET /api/settings/database on genuine direct localhost even when requireLogin=true and unauthenticated", async () => {
    const res = await proxy(makeLocalGuardRequest("/api/settings/database", {}, { method: "GET" }));

    expect(res).toBe(mocks.nextResponse);
  });

  it("rejects GET /api/settings/database on remote when requireLogin=true and unauthenticated", async () => {
    const res = await proxy(
      makeGuardRequest("/api/settings/database", { host: "router.example.com" }, { method: "GET" })
    );

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Unauthorized");
  });

  it("rejects GET /api/settings/database when Host: localhost or x-9r-real-ip is spoofed without valid peer token", async () => {
    const spoofedHostRes = await proxy(
      makeGuardRequest("/api/settings/database", { host: "localhost:20128" }, { method: "GET" })
    );
    expect(spoofedHostRes.status).toBe(401);

    const spoofedIpRes = await proxy(
      makeGuardRequest(
        "/api/settings/database",
        { host: "localhost:20128", "x-9r-real-ip": "127.0.0.1", "x-9r-peer-token": "wrong-token" },
        { method: "GET" }
      )
    );
    expect(spoofedIpRes.status).toBe(401);

    const proxiedRes = await proxy(
      makeLocalGuardRequest("/api/settings/database", { "x-9r-via-proxy": "1" }, { method: "GET" })
    );
    expect(proxiedRes.status).toBe(401);
  });

  it("allows POST /api/settings/database through middleware when requireLogin=false, rejects unauthenticated POST when requireLogin=true", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    const allowRes = await proxy(
      makeGuardRequest("/api/settings/database", { host: "router.example.com" }, { method: "POST" })
    );
    expect(allowRes).toBe(mocks.nextResponse);

    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    const rejectLocalRes = await proxy(
      makeLocalGuardRequest("/api/settings/database", {}, { method: "POST" })
    );
    expect(rejectLocalRes.status).toBe(401);
  });
});

describe("/api/settings/database & /api/settings routes (real SQLite + session auth)", () => {
  let tempDir;
  let localDb;
  let dashboardSession;
  let databaseRoute;
  let settingsRoute;

  function makeRouteRequest(urlPath, { method = "GET", headers = {}, authToken, body } = {}) {
    const requestHeaders = new Headers(headers);
    if (authToken && !requestHeaders.has("cookie")) {
      requestHeaders.set("cookie", `auth_token=${encodeURIComponent(authToken)}`);
    }
    const init = { method, headers: requestHeaders };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      if (!requestHeaders.has("content-type")) {
        requestHeaders.set("content-type", "application/json");
      }
    }
    return new Request(`http://localhost:20128${urlPath}`, init);
  }

  function makeLocalHeaders(extra = {}) {
    return {
      host: "localhost:20128",
      "x-9r-peer-token": PEER_TOKEN,
      "x-9r-real-ip": "127.0.0.1",
      ...extra,
    };
  }

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-db-export-auth-"));
    process.env.DATA_DIR = tempDir;
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    process.env.NODE_ENV = "production";
    process.env.INITIAL_PASSWORD = "secret-pass";

    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterSettingsCache;
    delete global.__nineRouterTranslationCache;
    vi.resetModules();

    localDb = await import("@/lib/localDb");
    dashboardSession = await import("@/lib/auth/dashboardSession");
    databaseRoute = await import("@/app/api/settings/database/route.js");
    settingsRoute = await import("@/app/api/settings/route.js");
  });

  afterEach(() => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global.__nineRouterSettingsCache;
    delete global.__nineRouterTranslationCache;
    restoreEnv("DATA_DIR", originalDataDir);
    restoreEnv("NINEROUTER_PEER_TOKEN", originalPeerToken);
    restoreEnv("NODE_ENV", originalNodeEnv);
    restoreEnv("INITIAL_PASSWORD", originalInitialPassword);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("exports without password when requireLogin is false (remote, no auth cookie)", async () => {
    await localDb.updateSettings({ requireLogin: false });

    const req = makeRouteRequest("/api/settings/database", {
      headers: { host: "router.example.com" },
    });
    const res = await databaseRoute.GET(req);

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload).toHaveProperty("settings");
    expect(payload.settings.requireLogin).toBe(false);
  });

  it("exports without password when logged in with a valid auth_token cookie on remote", async () => {
    await localDb.updateSettings({ requireLogin: true });
    const token = await dashboardSession.createDashboardAuthToken({ role: "admin" });

    const req = makeRouteRequest("/api/settings/database", {
      headers: { host: "router.example.com" },
      authToken: token,
    });
    const res = await databaseRoute.GET(req);

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload).toHaveProperty("settings");
  });

  it("exports without password on genuine localhost even when requireLogin is true and unauthenticated", async () => {
    await localDb.updateSettings({ requireLogin: true });

    const req = makeRouteRequest("/api/settings/database", {
      headers: makeLocalHeaders(),
    });
    const res = await databaseRoute.GET(req);

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload).toHaveProperty("settings");
  });

  it("rejects export without password on remote or spoofed localhost when requireLogin is true", async () => {
    await localDb.updateSettings({ requireLogin: true });

    const remoteRes = await databaseRoute.GET(
      makeRouteRequest("/api/settings/database", { headers: { host: "router.example.com" } })
    );
    expect(remoteRes.status).toBe(401);
    expect((await remoteRes.json()).error).toBe("Invalid password");

    const spoofedHostRes = await databaseRoute.GET(
      makeRouteRequest("/api/settings/database", { headers: { host: "localhost:20128" } })
    );
    expect(spoofedHostRes.status).toBe(401);

    const proxiedRes = await databaseRoute.GET(
      makeRouteRequest("/api/settings/database", {
        headers: makeLocalHeaders({ "x-9r-via-proxy": "1" }),
      })
    );
    expect(proxiedRes.status).toBe(401);
  });

  it("still allows export on remote with valid x-9r-password header when unauthenticated", async () => {
    await localDb.updateSettings({ requireLogin: true });

    const res = await databaseRoute.GET(
      makeRouteRequest("/api/settings/database", {
        headers: {
          host: "router.example.com",
          "x-9r-password": "secret-pass",
        },
      })
    );

    expect(res.status).toBe(200);
  });

  it("still requires valid password for POST /api/settings/database import even on localhost and when requireLogin=false", async () => {
    await localDb.updateSettings({ requireLogin: false });
    const exportedRes = await databaseRoute.GET(
      makeRouteRequest("/api/settings/database", { headers: makeLocalHeaders() })
    );
    const exportedPayload = await exportedRes.json();

    const missingPassRes = await databaseRoute.POST(
      makeRouteRequest("/api/settings/database", {
        method: "POST",
        headers: makeLocalHeaders(),
        body: { ...exportedPayload },
      })
    );
    expect(missingPassRes.status).toBe(401);
    expect((await missingPassRes.json()).error).toBe("Invalid password");

    const validPassRes = await databaseRoute.POST(
      makeRouteRequest("/api/settings/database", {
        method: "POST",
        headers: makeLocalHeaders(),
        body: { ...exportedPayload, password: "secret-pass" },
      })
    );
    expect(validPassRes.status).toBe(200);
    expect((await validPassRes.json()).success).toBe(true);
  });

  it("exposes isLocalhost and isAuthenticated accurately from GET /api/settings", async () => {
    const token = await dashboardSession.createDashboardAuthToken({ role: "admin" });

    // Upstream v0.6.13 defense-in-depth: GET /api/settings requires dashboard access when requireLogin=true
    await localDb.updateSettings({ requireLogin: true });
    const unauthLocalRes = await settingsRoute.GET(
      makeRouteRequest("/api/settings", { headers: makeLocalHeaders() })
    );
    expect(unauthLocalRes.status).toBe(401);

    const remoteAuthData = await (
      await settingsRoute.GET(
        makeRouteRequest("/api/settings", {
          headers: { host: "router.example.com" },
          authToken: token,
        })
      )
    ).json();
    expect(remoteAuthData.isLocalhost).toBe(false);
    expect(remoteAuthData.isAuthenticated).toBe(true);

    // When requireLogin=false, GET /api/settings exposes accurate locality/auth flags
    await localDb.updateSettings({ requireLogin: false });
    const localData = await (
      await settingsRoute.GET(makeRouteRequest("/api/settings", { headers: makeLocalHeaders() }))
    ).json();
    expect(localData.isLocalhost).toBe(true);
    expect(localData.isAuthenticated).toBe(false);

    const remoteUnauthData = await (
      await settingsRoute.GET(
        makeRouteRequest("/api/settings", { headers: { host: "router.example.com" } })
      )
    ).json();
    expect(remoteUnauthData.isLocalhost).toBe(false);
    expect(remoteUnauthData.isAuthenticated).toBe(false);
  });
});
