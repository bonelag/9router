import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PEER_TOKEN = "local-credential-test-peer-token";
const originalDataDir = process.env.DATA_DIR;
const originalPeerToken = process.env.NINEROUTER_PEER_TOKEN;
const originalNodeEnv = process.env.NODE_ENV;

function makeRequest(url, headers = {}) {
  return new Request(url, {
    method: "GET",
    headers,
  });
}

function makeLocalRequest(url, extraHeaders = {}) {
  const parsed = new URL(url);
  return makeRequest(url, {
    host: parsed.host,
    "x-9r-real-ip": "127.0.0.1",
    "x-9r-peer-token": PEER_TOKEN,
    ...extraHeaders,
  });
}

describe("localhost credential gating & standard JSON export", () => {
  let tempDir;
  let listProviders;
  let getProvider;
  let getCredentials;
  let listClientProviders;
  let createProviderConnection;
  let isLocalhostDashboardRequest;
  let toProviderConnectionResponse;
  let buildStandardProviderConnectionJson;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-localhost-creds-"));
    process.env.DATA_DIR = tempDir;
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    process.env.NODE_ENV = "production";
    delete global._dbAdapter;
    vi.resetModules();

    vi.doMock("next/server", () => ({
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), {
            status: init.status || 200,
            headers: {
              "Content-Type": "application/json",
              ...(init.headers || {}),
            },
          });
        },
      },
    }));

    ({ isLocalhostDashboardRequest } = await import("@/lib/auth/localRequest.js"));
    ({
      toProviderConnectionResponse,
      buildStandardProviderConnectionJson,
    } = await import("@/lib/providerConnectionResponse.js"));
    ({ GET: listProviders } = await import("@/app/api/providers/route.js"));
    ({ GET: getProvider } = await import("@/app/api/providers/[id]/route.js"));
    ({ GET: getCredentials } = await import("@/app/api/providers/[id]/credentials/route.js"));
    ({ GET: listClientProviders } = await import("@/app/api/providers/client/route.js"));
    ({ createProviderConnection } = await import("@/models/index.js"));
  });

  afterEach(() => {
    vi.doUnmock("next/server");
    vi.resetModules();
    global._dbAdapter?.instance?.close?.();
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });

    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;

    if (originalPeerToken === undefined) delete process.env.NINEROUTER_PEER_TOKEN;
    else process.env.NINEROUTER_PEER_TOKEN = originalPeerToken;

    process.env.NODE_ENV = originalNodeEnv;
  });

  it("identifies strict localhost requests and blocks proxied, remote, or spoofed requests", () => {
    expect(isLocalhostDashboardRequest(undefined)).toBe(false);
    expect(isLocalhostDashboardRequest(makeLocalRequest("http://localhost:20128/api/providers"))).toBe(true);
    expect(isLocalhostDashboardRequest(makeLocalRequest("http://127.0.0.1:20128/api/providers"))).toBe(true);
    expect(
      isLocalhostDashboardRequest(
        makeRequest("http://[::1]:20128/api/providers", {
          host: "[::1]:20128",
          "x-9r-real-ip": "::ffff:127.0.0.1",
          "x-9r-peer-token": PEER_TOKEN,
        })
      )
    ).toBe(true);
    // Next.js 16 standalone binds 0.0.0.0 and injects socket remoteAddress into
    // x-forwarded-for + host into x-forwarded-host after custom-server.js runs.
    expect(
      isLocalhostDashboardRequest(
        makeRequest("http://0.0.0.0:20128/api/providers", {
          host: "localhost:20128",
          "x-forwarded-for": "::1",
          "x-forwarded-host": "localhost:20128",
          "x-9r-real-ip": "::1",
          "x-9r-peer-token": PEER_TOKEN,
        })
      )
    ).toBe(true);

    // Reverse proxy / tunnel / forwarded requests must return false
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { "x-9r-via-proxy": "1" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { "x-forwarded-for": "203.0.113.5" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { "x-forwarded-host": "tunnel.example.com" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { "cf-connecting-ip": "203.0.113.5" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { host: "demo.trycloudflare.com" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeLocalRequest("http://localhost:20128/api/providers", { origin: "https://evil.example.com" })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeRequest("http://192.168.1.50:20128/api/providers", {
          host: "192.168.1.50:20128",
          "x-9r-real-ip": "192.168.1.50",
          "x-9r-peer-token": PEER_TOKEN,
        })
      )
    ).toBe(false);
    expect(
      isLocalhostDashboardRequest(
        makeRequest("http://localhost:20128/api/providers", {
          host: "localhost:20128",
          "x-9r-real-ip": "127.0.0.1",
          "x-9r-peer-token": "wrong-token",
        })
      )
    ).toBe(false);
  });

  it("reveals custom apiKey only for custom providers when includeCustomApiKey=true and cleans standard JSON", () => {
    const customConn = {
      id: "custom-1",
      provider: "openai-compatible-chat-abc",
      authType: "apikey",
      name: "key",
      apiKey: "sk-custom-123",
      priority: 1,
    };
    const builtinOAuthConn = {
      id: "oauth-1",
      provider: "codex",
      authType: "oauth",
      name: "work",
      email: "user@example.com",
      apiKey: "should-not-leak-on-builtin",
      accessToken: "at-secret",
      refreshToken: "rt-secret",
      idToken: "id-secret",
      expiresAt: "2026-12-31T00:00:00.000Z",
      priority: 2,
      isActive: true,
      testStatus: "unavailable",
      lastError: "rate limited",
      modelLock_gpt5: "2026-12-02T10:00:00.000Z",
      providerSpecificData: {
        chatgptAccountId: "acct-1",
        chatgptPlanType: "plus",
        proxyPoolId: "pool-1",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://proxy.internal:8080",
      },
    };

    expect(toProviderConnectionResponse(customConn).apiKey).toBeUndefined();
    expect(toProviderConnectionResponse(customConn, { includeCustomApiKey: true }).apiKey).toBe("sk-custom-123");
    expect(toProviderConnectionResponse(builtinOAuthConn, { includeCustomApiKey: true }).apiKey).toBeUndefined();
    expect(toProviderConnectionResponse(builtinOAuthConn, { includeCustomApiKey: true }).accessToken).toBeUndefined();

    const standardJson = buildStandardProviderConnectionJson(builtinOAuthConn);
    expect(standardJson).toEqual({
      provider: "codex",
      authType: "oauth",
      name: "work",
      email: "user@example.com",
      apiKey: "should-not-leak-on-builtin",
      accessToken: "at-secret",
      refreshToken: "rt-secret",
      idToken: "id-secret",
      expiresAt: "2026-12-31T00:00:00.000Z",
      providerSpecificData: {
        chatgptAccountId: "acct-1",
        chatgptPlanType: "plus",
      },
    });
    expect(standardJson.id).toBeUndefined();
    expect(standardJson.testStatus).toBeUndefined();
    expect(standardJson.modelLock_gpt5).toBeUndefined();
  });

  it("gates custom provider API keys and built-in standard JSON endpoints strictly to localhost", async () => {
    const customOpenAI = await createProviderConnection({
      provider: "openai-compatible-chat-111",
      authType: "apikey",
      name: "Custom OpenAI Key",
      apiKey: "sk-custom-openai-secret",
      testStatus: "active",
    });
    const customAnthropic = await createProviderConnection({
      provider: "anthropic-compatible-222",
      authType: "apikey",
      name: "Custom Anthropic Key",
      apiKey: "sk-custom-anthropic-secret",
      testStatus: "active",
    });
    const customEmbedding = await createProviderConnection({
      provider: "custom-embedding-333",
      authType: "apikey",
      name: "Custom Embedding Key",
      apiKey: "sk-custom-embedding-secret",
      testStatus: "active",
    });
    const builtinCodex = await createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "Codex Account",
      email: "codex@example.com",
      accessToken: "codex-at-secret",
      refreshToken: "codex-rt-secret",
      idToken: "codex-id-secret",
      expiresAt: "2027-01-01T00:00:00.000Z",
      providerSpecificData: {
        chatgptAccountId: "ws-123",
        proxyPoolId: "pool-hidden",
      },
      testStatus: "active",
    });
    const builtinOpenAI = await createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Built-in OpenAI Key",
      apiKey: "sk-builtin-openai-secret",
      testStatus: "active",
    });

    // 1. Remote GET /api/providers hides everything and marks isLocalhost: false
    const remoteListRes = await listProviders(
      makeLocalRequest("http://localhost:20128/api/providers", { "x-9r-via-proxy": "1" })
    );
    const remoteListData = await remoteListRes.json();
    expect(remoteListData.isLocalhost).toBe(false);
    expect(JSON.stringify(remoteListData)).not.toContain("sk-custom-openai-secret");
    expect(JSON.stringify(remoteListData)).not.toContain("sk-custom-anthropic-secret");
    expect(JSON.stringify(remoteListData)).not.toContain("sk-custom-embedding-secret");
    expect(JSON.stringify(remoteListData)).not.toContain("sk-builtin-openai-secret");
    expect(JSON.stringify(remoteListData)).not.toContain("codex-at-secret");

    // 2. Localhost GET /api/providers reveals custom provider apiKeys ONLY, never built-in secrets
    const localListRes = await listProviders(makeLocalRequest("http://localhost:20128/api/providers"));
    const localListData = await localListRes.json();
    expect(localListData.isLocalhost).toBe(true);
    expect(localListRes.headers.get("Cache-Control")).toBe("no-store");

    const byId = new Map(localListData.connections.map((c) => [c.id, c]));
    expect(byId.get(customOpenAI.id).apiKey).toBe("sk-custom-openai-secret");
    expect(byId.get(customAnthropic.id).apiKey).toBe("sk-custom-anthropic-secret");
    expect(byId.get(customEmbedding.id).apiKey).toBe("sk-custom-embedding-secret");
    expect(byId.get(builtinOpenAI.id).apiKey).toBeUndefined();
    expect(byId.get(builtinCodex.id).accessToken).toBeUndefined();
    expect(byId.get(builtinCodex.id).refreshToken).toBeUndefined();

    // 3. GET /api/providers/[id] mirrors the exact same policy
    const remoteDetailRes = await getProvider(
      makeRequest(`https://router.example.com/api/providers/${customOpenAI.id}`),
      { params: Promise.resolve({ id: customOpenAI.id }) }
    );
    const remoteDetailData = await remoteDetailRes.json();
    expect(remoteDetailData.isLocalhost).toBe(false);
    expect(remoteDetailData.connection.apiKey).toBeUndefined();

    const localDetailRes = await getProvider(
      makeLocalRequest(`http://localhost:20128/api/providers/${customOpenAI.id}`),
      { params: Promise.resolve({ id: customOpenAI.id }) }
    );
    const localDetailData = await localDetailRes.json();
    expect(localDetailData.isLocalhost).toBe(true);
    expect(localDetailData.connection.apiKey).toBe("sk-custom-openai-secret");

    // 4. GET /api/providers/[id]/credentials rejects non-localhost with 403
    const remoteCredRes = await getCredentials(
      makeLocalRequest(`http://localhost:20128/api/providers/${builtinCodex.id}/credentials`, {
        "x-9r-via-proxy": "1",
      }),
      { params: Promise.resolve({ id: builtinCodex.id }) }
    );
    expect(remoteCredRes.status).toBe(403);
    expect(JSON.stringify(await remoteCredRes.json())).not.toContain("codex-at-secret");

    // 5. GET /api/providers/[id]/credentials returns 404 for missing ID on localhost
    const missingCredRes = await getCredentials(
      makeLocalRequest("http://localhost:20128/api/providers/nonexistent/credentials"),
      { params: Promise.resolve({ id: "nonexistent" }) }
    );
    expect(missingCredRes.status).toBe(404);

    // 6. GET /api/providers/[id]/credentials returns custom apiKey on localhost
    const customCredRes = await getCredentials(
      makeLocalRequest(`http://localhost:20128/api/providers/${customOpenAI.id}/credentials`),
      { params: Promise.resolve({ id: customOpenAI.id }) }
    );
    expect(customCredRes.status).toBe(200);
    expect(await customCredRes.json()).toEqual({
      isLocalhost: true,
      isCustom: true,
      apiKey: "sk-custom-openai-secret",
    });

    // 7. GET /api/providers/[id]/credentials returns standardJson for built-in providers on localhost
    const codexCredRes = await getCredentials(
      makeLocalRequest(`http://localhost:20128/api/providers/${builtinCodex.id}/credentials`),
      { params: Promise.resolve({ id: builtinCodex.id }) }
    );
    expect(codexCredRes.status).toBe(200);
    expect(await codexCredRes.json()).toEqual({
      isLocalhost: true,
      isCustom: false,
      standardJson: {
        provider: "codex",
        authType: "oauth",
        name: "Codex Account",
        email: "codex@example.com",
        accessToken: "codex-at-secret",
        refreshToken: "codex-rt-secret",
        idToken: "codex-id-secret",
        expiresAt: "2027-01-01T00:00:00.000Z",
        providerSpecificData: {
          chatgptAccountId: "ws-123",
        },
      },
    });

    const openaiCredRes = await getCredentials(
      makeLocalRequest(`http://localhost:20128/api/providers/${builtinOpenAI.id}/credentials`),
      { params: Promise.resolve({ id: builtinOpenAI.id }) }
    );
    expect(openaiCredRes.status).toBe(200);
    expect(await openaiCredRes.json()).toEqual({
      isLocalhost: true,
      isCustom: false,
      standardJson: {
        provider: "openai",
        authType: "apikey",
        name: "Built-in OpenAI Key",
        apiKey: "sk-builtin-openai-secret",
      },
    });

    // 8. GET /api/providers/client reports isLocalhost accurately without exposing secrets
    const localClientRes = await listClientProviders(
      makeLocalRequest("http://localhost:20128/api/providers/client?page=1&pageSize=20")
    );
    const localClientData = await localClientRes.json();
    expect(localClientData.isLocalhost).toBe(true);
    expect(JSON.stringify(localClientData)).not.toContain("codex-at-secret");

    const remoteClientRes = await listClientProviders(
      makeLocalRequest("http://localhost:20128/api/providers/client?page=1&pageSize=20", {
        "x-9r-via-proxy": "1",
      })
    );
    const remoteClientData = await remoteClientRes.json();
    expect(remoteClientData.isLocalhost).toBe(false);
  });
});
