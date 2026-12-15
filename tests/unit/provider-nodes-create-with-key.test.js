import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("POST /api/provider-nodes initial API key & optional Model ID validation", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-provider-node-key-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
  });

  afterEach(() => {
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("creates node + saves verified API key #1 (priority 1, null defaultModel when omitted) for openai-compatible, anthropic-compatible, and custom-embedding", async () => {
    const { POST } = await import("../../src/app/api/provider-nodes/route.js");
    const { getProviderConnections, getProviderNodes } = await import("../../src/models/index.js");

    expect(await getProviderNodes()).toEqual([]);
    expect(await getProviderConnections()).toEqual([]);

    const cases = [
      {
        name: "My OpenAI Proxy",
        prefix: "myoai",
        type: "openai-compatible",
        apiType: "chat",
        baseUrl: "https://api.example.com/v1",
        initialApiKey: "sk-oai-123",
        initialTestStatus: "active",
      },
      {
        name: "My Claude Proxy",
        prefix: "mycl",
        type: "anthropic-compatible",
        baseUrl: "https://claude.example.com/v1/messages",
        customHeaders: [{ key: "User-Agent", value: "claude-cli/2.1.0 (external, cli)" }],
        headersEnabled: true,
        initialApiKey: "sk-ant-456",
        initialTestStatus: "active",
      },
      {
        name: "My Embed Proxy",
        prefix: "myemb",
        type: "custom-embedding",
        baseUrl: "https://embed.example.com/v1/embeddings",
        initialApiKey: "sk-emb-789",
        initialTestStatus: "active",
      },
    ];

    for (const payload of cases) {
      const res = await POST(
        new Request("http://localhost:20128/api/provider-nodes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            host: "localhost:20128",
          },
          body: JSON.stringify(payload),
        })
      );
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.node).toBeDefined();
      expect(body.node.name).toBe(payload.name);
      expect(body.connection).toBeDefined();
      expect(body.connection).toMatchObject({
        provider: body.node.id,
        name: `${payload.name} 1`,
        priority: 1,
        testStatus: "active",
        isActive: true,
      });
      expect(body.connection.defaultModel ?? null).toBeNull();
    }

    const storedConnections = await getProviderConnections();
    expect(storedConnections).toHaveLength(3);
    expect(storedConnections.map((c) => [c.name, c.apiKey, c.priority, c.defaultModel ?? null])).toEqual([
      ["My OpenAI Proxy 1", "sk-oai-123", 1, null],
      ["My Claude Proxy 1", "sk-ant-456", 1, null],
      ["My Embed Proxy 1", "sk-emb-789", 1, null],
    ]);
  });

  it("creates only the provider node when initialApiKey is omitted", async () => {
    const { POST } = await import("../../src/app/api/provider-nodes/route.js");
    const { getProviderConnections, getProviderNodes } = await import("../../src/models/index.js");

    const res = await POST(
      new Request("http://localhost:20128/api/provider-nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Keyless Node",
          prefix: "keyless",
          type: "openai-compatible",
          apiType: "responses",
          baseUrl: "https://api.example.com/v1",
        }),
      })
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.node.name).toBe("Keyless Node");
    expect(body.connection).toBeUndefined();
    expect(await getProviderNodes()).toHaveLength(1);
    expect(await getProviderConnections()).toEqual([]);
  });

  it("validates custom-embedding without modelId via GET /models and with modelId via POST /embeddings", async () => {
    const proxyAwareFetch = vi.fn(async (url, opts) => {
      if (url === "https://embed.example.com/v1/models" && opts.method === "GET") {
        return new Response(JSON.stringify({ data: [{ id: "text-embedding-3-small" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://embed.example.com/v1/embeddings" && opts.method === "POST") {
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://no-models.example.com/v1/models") {
        return new Response("Not found", { status: 404 });
      }
      return new Response("Unauthorized", { status: 401 });
    });

    vi.doMock("@/dashboardGuard", () => ({
      isLocalRequest: () => true,
    }));
    vi.doMock("open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch,
    }));

    const { POST: validateNode } = await import("../../src/app/api/provider-nodes/validate/route.js");

    // 1. No modelId -> probes /models cleanly
    const modelsRes = await validateNode(
      new Request("http://localhost:20128/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: "https://embed.example.com/v1",
          apiKey: "sk-emb-ok",
          type: "custom-embedding",
        }),
      })
    );
    expect(modelsRes.status).toBe(200);
    expect(await modelsRes.json()).toEqual({ valid: true, method: "models" });

    // 2. With modelId -> probes /embeddings cleanly
    const embedRes = await validateNode(
      new Request("http://localhost:20128/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: "https://embed.example.com/v1",
          apiKey: "sk-emb-ok",
          type: "custom-embedding",
          modelId: "text-embedding-3-small",
        }),
      })
    );
    expect(embedRes.status).toBe(200);
    expect(await embedRes.json()).toEqual({ valid: true, method: "embeddings", dimensions: 3 });

    // 3. 404 on /models without modelId gives actionable hint
    const notFoundRes = await validateNode(
      new Request("http://localhost:20128/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: "https://no-models.example.com/v1",
          apiKey: "sk-emb-ok",
          type: "custom-embedding",
        }),
      })
    );
    expect(notFoundRes.status).toBe(200);
    const notFoundJson = await notFoundRes.json();
    expect(notFoundJson.valid).toBe(false);
    expect(notFoundJson.error).toContain("Model ID");
  });
});
