import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";

const aliasKv = makeKv("modelAliases");
const customKv = makeKv("customModels");
const mitmKv = makeKv("mitmAlias");

// modelAliases: key=alias, value=modelString
export async function getModelAliases() {
  return await aliasKv.getAll();
}

export async function setModelAlias(alias, model) {
  await aliasKv.set(alias, model);
}

export async function deleteModelAlias(alias) {
  await aliasKv.remove(alias);
}

// customModels: key=`${providerAlias}|${id}|${type}`, value=full model object
function customKey(providerAlias, id, type) {
  return `${providerAlias}|${id}|${type}`;
}

export async function getCustomModels() {
  const all = await customKv.getAll();
  return Object.values(all);
}

function upsertCustomModelRow(db, { providerAlias, id, type = "llm", name, caps, transport, upstreamModelId }) {
  const k = customKey(providerAlias, id, type);
  const cleanUpstream = typeof upstreamModelId === "string" && upstreamModelId.trim()
    ? upstreamModelId.trim()
    : null;
  const row = db.get(`SELECT value FROM kv WHERE scope = 'customModels' AND key = ?`, [k]);
  if (row) {
    const prev = parseJson(row.value) || {};
    const next = {
      ...prev,
      ...(name ? { name } : {}),
      ...(caps ? { caps } : {}),
      ...(transport ? { transport } : {}),
      ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
    };
    db.run(`UPDATE kv SET value = ? WHERE scope = 'customModels' AND key = ?`, [stringifyJson(next), k]);
    return false;
  }
  const value = stringifyJson({
    providerAlias,
    id,
    type,
    name: name || id,
    ...(caps ? { caps } : {}),
    ...(transport ? { transport } : {}),
    ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
  });
  db.run(`INSERT INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, value]);
  return true;
}

// Atomic upsert inside transaction to prevent duplicate races.
// Re-adding an existing model updates caps/name/transport without resetting omitted fields.
export async function addCustomModel({ providerAlias, id, type = "llm", name, caps, transport, upstreamModelId }) {
  const db = await getAdapter();
  let added = false;
  db.transaction(() => {
    added = upsertCustomModelRow(db, { providerAlias, id, type, name, caps, transport, upstreamModelId });
  });
  return added;
}

export async function addCustomModelsBatch(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { addedCount: 0, updatedCount: 0 };
  }
  const db = await getAdapter();
  let addedCount = 0;
  let updatedCount = 0;
  db.transaction(() => {
    for (const item of items) {
      if (!item?.providerAlias || !item?.id) continue;
      const inserted = upsertCustomModelRow(db, {
        providerAlias: item.providerAlias,
        id: item.id,
        type: item.type || "llm",
        name: item.name,
        caps: item.caps,
        transport: item.transport,
        upstreamModelId: item.upstreamModelId,
      });
      if (inserted) addedCount += 1;
      else updatedCount += 1;
    }
  });
  return { addedCount, updatedCount };
}

export async function deleteCustomModel({ providerAlias, id, type = "llm" }) {
  await customKv.remove(customKey(providerAlias, id, type));
}

export async function deleteCustomModelsBatch({ providerAlias, ids, type = "llm" }) {
  if (!providerAlias || !Array.isArray(ids) || ids.length === 0) return 0;
  const uniqueIds = Array.from(
    new Set(ids.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))
  );
  if (uniqueIds.length === 0) return 0;
  const db = await getAdapter();
  db.transaction(() => {
    for (const id of uniqueIds) {
      db.run(`DELETE FROM kv WHERE scope = 'customModels' AND key = ?`, [customKey(providerAlias, id, type)]);
    }
  });
  return uniqueIds.length;
}

export async function deleteCustomModelsForProvider({ providerAlias, type }) {
  const db = await getAdapter();
  db.transaction(() => {
    if (type) {
      db.run(`DELETE FROM kv WHERE scope = 'customModels' AND key LIKE ?`, [`${providerAlias}|%|${type}`]);
    } else {
      db.run(`DELETE FROM kv WHERE scope = 'customModels' AND (key LIKE ? OR key = ?)`, [`${providerAlias}|%`, providerAlias]);
    }
  });
}

// mitmAlias: key=toolName, value=mappings object
export async function getMitmAlias(toolName) {
  if (toolName) {
    const v = await mitmKv.get(toolName);
    return v || {};
  }
  return await mitmKv.getAll();
}

export async function setMitmAliasAll(toolName, mappings) {
  await mitmKv.set(toolName, mappings || {});
}
