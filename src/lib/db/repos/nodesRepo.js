import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

function rowToNode(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    type: row.type,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function nodeToRow(n) {
  const { id, type, name, createdAt, updatedAt, ...rest } = n;
  return {
    id,
    type: type ?? null,
    name: name ?? null,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

function upsert(db, n) {
  const r = nodeToRow(n);
  db.run(
    `INSERT INTO providerNodes(id, type, name, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       type=excluded.type, name=excluded.name, data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.type, r.name, r.data, r.createdAt, r.updatedAt]
  );
}

function sortProviderNodes(nodes) {
  return nodes
    .map((node, index) => ({ node, index }))
    .sort((a, b) => {
      const oa = Number.isFinite(a.node.sortOrder) ? a.node.sortOrder : Number.MAX_SAFE_INTEGER;
      const ob = Number.isFinite(b.node.sortOrder) ? b.node.sortOrder : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.index - b.index;
    })
    .map(({ node }) => node);
}

export async function getProviderNodes(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.type) { where.push("type = ?"); params.push(filter.type); }
  const sql = `SELECT * FROM providerNodes${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  return sortProviderNodes(db.all(sql, params).map(rowToNode));
}

export async function getProviderNodeById(id) {
  const db = await getAdapter();
  return rowToNode(db.get(`SELECT * FROM providerNodes WHERE id = ?`, [id]));
}

export async function createProviderNode(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const { id, type, name, prefix, apiType, baseUrl, ...extra } = data;
  let created = null;
  db.transaction(() => {
    const existing = sortProviderNodes(db.all(`SELECT * FROM providerNodes`).map(rowToNode));
    let sortOrder = extra.sortOrder;

    // Only assign explicit sortOrder when the user has already customized order
    // (or caller specifies one) so default SQLite append order stays intact.
    if (!Number.isFinite(sortOrder) && existing.some((n) => Number.isFinite(n.sortOrder))) {
      let nextOrder = existing.reduce(
        (max, n) => (Number.isFinite(n.sortOrder) ? Math.max(max, n.sortOrder) : max),
        -1
      ) + 1;
      for (const item of existing) {
        if (!Number.isFinite(item.sortOrder)) {
          upsert(db, { ...item, sortOrder: nextOrder });
          nextOrder += 1;
        }
      }
      sortOrder = nextOrder;
    }

    created = {
      id: id || uuidv4(),
      type,
      name,
      prefix,
      apiType,
      baseUrl,
      createdAt: now,
      updatedAt: now,
      ...extra,
      ...(Number.isFinite(sortOrder) ? { sortOrder } : {}),
    };
    upsert(db, created);
  });
  return created;
}

export async function reorderProviderNodes(orderedIds = []) {
  const db = await getAdapter();
  const uniqueIds = [...new Set(
    (Array.isArray(orderedIds) ? orderedIds : [])
      .filter((id) => typeof id === "string" && id.trim())
      .map((id) => id.trim())
  )];

  let ordered = [];
  db.transaction(() => {
    const existing = sortProviderNodes(db.all(`SELECT * FROM providerNodes`).map(rowToNode));
    const byId = new Map(existing.map((node) => [node.id, node]));
    const placed = new Set();

    for (const id of uniqueIds) {
      const node = byId.get(id);
      if (node) {
        ordered.push(node);
        placed.add(id);
      }
    }
    for (const node of existing) {
      if (!placed.has(node.id)) {
        ordered.push(node);
      }
    }

    const now = new Date().toISOString();
    ordered = ordered.map((node, index) => {
      if (node.sortOrder === index) return node;
      const updated = { ...node, sortOrder: index, updatedAt: now };
      upsert(db, updated);
      return updated;
    });
  });

  return ordered;
}

export async function updateProviderNode(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerNodes WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToNode(row), ...data, updatedAt: new Date().toISOString() };
    upsert(db, merged);
    result = merged;
  });
  return result;
}

export async function deleteProviderNode(id) {
  const db = await getAdapter();
  let removed = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerNodes WHERE id = ?`, [id]);
    if (!row) return;
    removed = rowToNode(row);
    db.run(`DELETE FROM providerNodes WHERE id = ?`, [id]);
    db.run(`DELETE FROM kv WHERE scope = 'customModels' AND key LIKE ?`, [`${id}|%`]);
  });
  return removed;
}
