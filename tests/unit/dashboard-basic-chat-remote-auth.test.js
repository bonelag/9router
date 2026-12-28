import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));

const { proxy } = await import("../../src/dashboardGuard.js");
const { hasDashboardLlmAccess, DASHBOARD_CLIENT_HEADER } = await import("../../src/lib/auth/dashboardLlmAccess.js");

function remoteRequest(pathname, headers = {}, { authToken, method = "POST" } = {}) {
  return {
    method,
    nextUrl: {
      pathname,
      searchParams: new URL(`https://jko.qd.je${pathname}`).searchParams,
    },
    headers: new Headers({
      host: "jko.qd.je",
      "x-9r-via-proxy": "1",
      ...headers,
    }),
    cookies: {
      get: vi.fn((name) => (name === "auth_token" && authToken ? { value: authToken } : undefined)),
    },
    url: `https://jko.qd.je${pathname}`,
  };
}

describe("Basic Chat same-origin remote dashboard auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireLogin: true, requireApiKey: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockImplementation(async (token) => token === "valid-jwt");
  });

  it("allows remote /v1/models and Basic Chat POST calls with valid same-origin dashboard cookie", async () => {
    const modelsRes = await proxy(
      remoteRequest(
        "/v1/models",
        {
          "sec-fetch-site": "same-origin",
          referer: "https://jko.qd.je/dashboard/basic-chat",
          [DASHBOARD_CLIENT_HEADER]: "1",
        },
        { method: "GET", authToken: "valid-jwt" }
      )
    );
    expect(modelsRes).toBe(mocks.nextResponse);

    const chatRes = await proxy(
      remoteRequest(
        "/api/v1/chat/completions",
        {
          origin: "https://jko.qd.je",
          "sec-fetch-site": "same-origin",
          [DASHBOARD_CLIENT_HEADER]: "1",
        },
        { method: "POST", authToken: "valid-jwt" }
      )
    );
    expect(chatRes).toBe(mocks.nextResponse);

    const imageRes = await proxy(
      remoteRequest(
        "/api/v1/images/generations",
        {
          origin: "https://jko.qd.je",
          "sec-fetch-site": "same-origin",
          [DASHBOARD_CLIENT_HEADER]: "1",
        },
        { method: "POST", authToken: "valid-jwt" }
      )
    );
    expect(imageRes).toBe(mocks.nextResponse);
  });

  it("rejects cross-origin CSRF attempts even when auth_token cookie is valid", async () => {
    const crossOrigin = await proxy(
      remoteRequest(
        "/api/v1/chat/completions",
        {
          origin: "https://evil.example.com",
          "sec-fetch-site": "cross-site",
        },
        { method: "POST", authToken: "valid-jwt" }
      )
    );
    expect(crossOrigin.status).toBe(401);
    expect(crossOrigin.body.error).toBe("API key required for remote API access");

    const spoofedSite = await proxy(
      remoteRequest(
        "/api/v1/chat/completions",
        {
          origin: "https://jko.qd.je",
          "sec-fetch-site": "cross-site",
        },
        { method: "POST", authToken: "valid-jwt" }
      )
    );
    expect(spoofedSite.status).toBe(401);
  });

  it("allows Basic Chat header over same-origin when requireLogin is false, while blocking generic external calls", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false, requireApiKey: false });

    const basicChatRes = await proxy(
      remoteRequest(
        "/v1/models",
        {
          "sec-fetch-site": "same-origin",
          referer: "https://jko.qd.je/dashboard/basic-chat",
          [DASHBOARD_CLIENT_HEADER]: "1",
        },
        { method: "GET" }
      )
    );
    expect(basicChatRes).toBe(mocks.nextResponse);

    const externalApiRes = await proxy(
      remoteRequest("/v1/models", {}, { method: "GET" })
    );
    expect(externalApiRes.status).toBe(401);
    expect(externalApiRes.body.error).toBe("API key required for remote API access");

    // Header alone without explicit browser same-origin headers must still fail (anti-curl spoof)
    const curlWithHeaderRes = await proxy(
      remoteRequest("/v1/models", { [DASHBOARD_CLIENT_HEADER]: "1" }, { method: "GET" })
    );
    expect(curlWithHeaderRes.status).toBe(401);
  });

  it("rejects Basic Chat header when requireLogin is true and JWT is absent or invalid", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: true });

    const unauthRes = await proxy(
      remoteRequest(
        "/v1/models",
        {
          "sec-fetch-site": "same-origin",
          origin: "https://jko.qd.je",
          [DASHBOARD_CLIENT_HEADER]: "1",
        },
        { method: "GET" }
      )
    );
    expect(unauthRes.status).toBe(401);
  });

  it("supports raw Cookie header on standard Request objects used in chat/image handlers", async () => {
    const req = new Request("https://jko.qd.je/api/v1/chat/completions", {
      method: "POST",
      headers: {
        host: "jko.qd.je",
        origin: "https://jko.qd.je",
        "sec-fetch-site": "same-origin",
        cookie: "other=1; auth_token=valid-jwt",
      },
    });
    expect(await hasDashboardLlmAccess(req, { settings: { requireLogin: true } })).toBe(true);

    const badOriginReq = new Request("https://jko.qd.je/api/v1/chat/completions", {
      method: "POST",
      headers: {
        host: "jko.qd.je",
        origin: "https://attacker.test",
        "sec-fetch-site": "cross-site",
        cookie: "auth_token=valid-jwt",
      },
    });
    expect(await hasDashboardLlmAccess(badOriginReq, { settings: { requireLogin: true } })).toBe(false);
  });
});
