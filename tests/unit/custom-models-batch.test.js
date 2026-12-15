import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("custom models batch persistence & /api/models/custom batch route", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-custom-batch-"));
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

  it("addCustomModelsBatch inserts 50 models, preserves caps on name updates, and deleteCustomModelsBatch deletes only targeted provider/type", async () => {
    const {
      getCustomModels,
      addCustomModel,
      addCustomModelsBatch,
      deleteCustomModelsBatch,
    } = await import("../../src/lib/db/repos/aliasRepo.js");

    expect(await getCustomModels()).toEqual([]);

    await addCustomModel({
      providerAlias: "xci",
      id: "gpt-6.1-sol",
      type: "llm",
      name: "Old Name",
      caps: { vision: true, reasoning: true },
    });
    await addCustomModel({
      providerAlias: "xci",
      id: "gpt-6.1-sol",
      type: "stt",
      name: "Other Type",
    });
    await addCustomModel({
      providerAlias: "other",
      id: "gpt-6.1-sol",
      type: "llm",
      name: "Other Provider",
    });

    const items = Array.from({ length: 50 }, (_, index) => ({
      providerAlias: "xci",
      id: `model-${index + 1}`,
      type: "llm",
      name: `Model ${index + 1}`,
    }));
    // Include duplicate inside batch and existing model with updated name (caps should stay intact)
    items.push(
      { providerAlias: "xci", id: "model-1", type: "llm", name: "Model 1 Duplicate" },
      { providerAlias: "xci", id: "gpt-6.1-sol", type: "llm", name: "GPT 6.1 Sol Updated" },
    );

    const summary = await addCustomModelsBatch(items);
    expect(summary.addedCount).toBe(50);
    expect(summary.updatedCount).toBe(2);

    const allAfterAdd = await getCustomModels();
    const xciLlm = allAfterAdd.filter((m) => m.providerAlias === "xci" && m.type === "llm");
    expect(xciLlm).toHaveLength(51);

    const preserved = xciLlm.find((m) => m.id === "gpt-6.1-sol");
    expect(preserved).toMatchObject({
      name: "GPT 6.1 Sol Updated",
      caps: { vision: true, reasoning: true },
    });

    const deletedCount = await deleteCustomModelsBatch({
      providerAlias: "xci",
      ids: ["model-1", "model-2", "gpt-6.1-sol"],
      type: "llm",
    });
    expect(deletedCount).toBe(3);

    const allAfterDelete = await getCustomModels();
    const remainingXciLlm = allAfterDelete.filter((m) => m.providerAlias === "xci" && m.type === "llm");
    expect(remainingXciLlm).toHaveLength(48);
    expect(allAfterDelete.some((m) => m.providerAlias === "xci" && m.type === "stt" && m.id === "gpt-6.1-sol")).toBe(true);
    expect(allAfterDelete.some((m) => m.providerAlias === "other" && m.type === "llm" && m.id === "gpt-6.1-sol")).toBe(true);
  });

  it("POST /api/models/custom saves batch in one request, clears '*' + imported IDs from deletedModels, and keeps single POST working", async () => {
    const {
      deleteOfficialModels,
      getDeletedByProvider,
    } = await import("../../src/lib/db/repos/deletedModelsRepo.js");
    const { getCustomModels } = await import("../../src/lib/db/repos/aliasRepo.js");
    const { POST, GET } = await import("../../src/app/api/models/custom/route.js");

    await deleteOfficialModels("mycompat", ["*", "batch-a", "batch-b", "unrelated-deleted"]);

    const batchRes = await POST(
      new Request("http://localhost/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerAlias: "mycompat",
          models: [
            { id: "batch-a", name: "Batch A" },
            { id: "batch-b", name: "Batch B", caps: { vision: true, invalid: "ignore-me" } },
            { id: "batch-a", name: "Batch A Latest" },
          ],
        }),
      })
    );
    expect(batchRes.status).toBe(200);
    const batchJson = await batchRes.json();
    expect(batchJson).toMatchObject({ success: true, count: 2, addedCount: 2, updatedCount: 0 });

    expect(await getDeletedByProvider("mycompat")).toEqual(["unrelated-deleted"]);

    const singleRes = await POST(
      new Request("http://localhost/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: "mycompat", id: "single-c", type: "llm" }),
      })
    );
    expect(singleRes.status).toBe(200);

    const getRes = await GET();
    const getJson = await getRes.json();
    expect(getJson.models.map((m) => m.id).sort()).toEqual(["batch-a", "batch-b", "single-c"]);
    const stored = await getCustomModels();
    const batchB = stored.find((m) => m.id === "batch-b");
    expect(batchB.caps).toEqual({ vision: true });
  });

  it("DELETE /api/models/custom deletes multiple models in JSON batch mode while preserving remaining models", async () => {
    const { POST, DELETE: deleteCustom } = await import("../../src/app/api/models/custom/route.js");
    const { getCustomModels } = await import("../../src/lib/db/repos/aliasRepo.js");

    await POST(
      new Request("http://localhost/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerAlias: "xci",
          models: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
        }),
      })
    );

    const delRes = await deleteCustom(
      new Request("http://localhost/api/models/custom", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: "xci", ids: ["m1", "m3"], type: "llm" }),
      })
    );
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json();
    expect(delJson).toEqual({ success: true, deletedCount: 2 });

    const remaining = await getCustomModels();
    expect(remaining.map((m) => m.id)).toEqual(["m2"]);
  });
});
