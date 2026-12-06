import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  isCustomProviderNode,
  mapCustomProviderNode,
  reorderCustomProviderNodes,
  sortProviderNodesByOrder,
} from "@/app/(dashboard)/dashboard/providers/utils.js";

const originalDataDir = process.env.DATA_DIR;

async function setupReorderContext() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-custom-reorder-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  vi.doMock("next/server", () => ({
    NextResponse: {
      json(body, init = {}) {
        return new Response(JSON.stringify(body), {
          status: init.status || 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  }));

  const nodesRoute = await import("@/app/api/provider-nodes/route.js");
  const reorderRoute = await import("@/app/api/provider-nodes/reorder/route.js");
  const { createProviderNode, getProviderNodes } = await import("@/models/index.js");

  return {
    GET: nodesRoute.GET,
    POST: nodesRoute.POST,
    PUT_REORDER: reorderRoute.PUT,
    createProviderNode,
    getProviderNodes,
    cleanup() {
      try { globalThis._dbAdapter?.instance?.close?.(); } catch {}
      globalThis._dbAdapter = undefined;
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

describe("custom provider reorder helpers", () => {
  it("sorts nodes by numeric sortOrder while preserving relative order for unordered items", () => {
    const nodes = [
      { id: "n1", type: "openai-compatible", name: "First" },
      { id: "n2", type: "openai-compatible", name: "Second", sortOrder: 1 },
      { id: "n3", type: "anthropic-compatible", name: "Zero", sortOrder: 0 },
      { id: "n4", type: "openai-compatible", name: "Last" },
    ];

    expect(sortProviderNodesByOrder(nodes).map((n) => n.id)).toEqual([
      "n3",
      "n2",
      "n1",
      "n4",
    ]);
  });

  it("reorders mixed OpenAI and Anthropic custom nodes while leaving non-custom nodes intact", () => {
    const nodes = [
      { id: "emb-1", type: "custom-embedding", name: "Embed" },
      { id: "oai-1", type: "openai-compatible", name: "Agent Router", apiType: "responses" },
      { id: "oai-2", type: "openai-compatible", name: "Xingchi", apiType: "chat" },
      { id: "ant-1", type: "anthropic-compatible", name: "Claude Proxy" },
    ];

    const next = reorderCustomProviderNodes(nodes, "ant-1", "oai-1");
    expect(next.map((n) => n.id)).toEqual(["emb-1", "ant-1", "oai-1", "oai-2"]);
    expect(next.filter(isCustomProviderNode).map((n) => n.sortOrder)).toEqual([0, 1, 2]);
    expect(mapCustomProviderNode(next[1])).toMatchObject({
      id: "ant-1",
      name: "Claude Proxy",
      textIcon: "AC",
    });
    expect(mapCustomProviderNode(next[2])).toMatchObject({
      id: "oai-1",
      name: "Agent Router",
      apiType: "responses",
      textIcon: "OC",
    });
  });

  it("returns original nodes array when drag target is missing or unchanged", () => {
    const nodes = [
      { id: "oai-1", type: "openai-compatible", name: "A" },
      { id: "oai-2", type: "openai-compatible", name: "B" },
    ];

    expect(reorderCustomProviderNodes(nodes, "oai-1", "oai-1")).toBe(nodes);
    expect(reorderCustomProviderNodes(nodes, "oai-1", "missing")).toBe(nodes);
  });
});

describe("custom provider reorder API & DB persistence", () => {
  let cleanup = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.doUnmock("next/server");
    vi.resetModules();
    vi.clearAllMocks();
    cleanup();
    cleanup = () => {};
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("persists reordered custom provider nodes across GET and keeps newly created nodes at the end", async () => {
    const ctx = await setupReorderContext();
    cleanup = ctx.cleanup;

    const n1 = await ctx.createProviderNode({
      id: "openai-compatible-chat-1",
      type: "openai-compatible",
      name: "Agent Router",
      prefix: "agr",
      apiType: "responses",
      baseUrl: "https://agent.example/v1",
    });
    const n2 = await ctx.createProviderNode({
      id: "openai-compatible-chat-2",
      type: "openai-compatible",
      name: "Xingchi",
      prefix: "xci",
      apiType: "responses",
      baseUrl: "https://xingchi.example/v1",
    });
    const n3 = await ctx.createProviderNode({
      id: "anthropic-compatible-1",
      type: "anthropic-compatible",
      name: "Anthropic Proxy",
      prefix: "ant",
      baseUrl: "https://ant.example/v1",
    });
    const emb = await ctx.createProviderNode({
      id: "custom-embedding-1",
      type: "custom-embedding",
      name: "Custom Embed",
      prefix: "emb",
      baseUrl: "https://emb.example/v1",
    });

    const badRes = await ctx.PUT_REORDER(new Request("https://9router.local/api/provider-nodes/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds: "not-an-array" }),
    }));
    expect(badRes.status).toBe(400);

    const reorderRes = await ctx.PUT_REORDER(new Request("https://9router.local/api/provider-nodes/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds: [n3.id, n2.id, n1.id] }),
    }));
    expect(reorderRes.status).toBe(200);
    const reorderBody = await reorderRes.json();
    expect(reorderBody.nodes.map((n) => n.id)).toEqual([n3.id, n2.id, n1.id, emb.id]);

    const getRes = await ctx.GET();
    const getBody = await getRes.json();
    expect(getBody.nodes.map((n) => n.id)).toEqual([n3.id, n2.id, n1.id, emb.id]);
    expect(getBody.nodes[0]).toMatchObject({ name: "Anthropic Proxy", sortOrder: 0 });
    expect(getBody.nodes[1]).toMatchObject({ name: "Xingchi", apiType: "responses", sortOrder: 1 });

    // Adding a new node after reordering should append after existing custom nodes
    const createRes = await ctx.POST(new Request("https://9router.local/api/provider-nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "openai-compatible",
        name: "Moyuu",
        prefix: "myu",
        apiType: "chat",
        baseUrl: "https://moyuu.example/v1",
      }),
    }));
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();

    const afterCreateNodes = await ctx.getProviderNodes();
    expect(afterCreateNodes.map((n) => n.id)).toEqual([
      n3.id,
      n2.id,
      n1.id,
      emb.id,
      createdBody.node.id,
    ]);
  });
});
