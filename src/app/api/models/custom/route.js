import { NextResponse } from "next/server";
import {
  getCustomModels,
  addCustomModel,
  addCustomModelsBatch,
  deleteCustomModel,
  deleteCustomModelsBatch,
  deleteCustomModelsForProvider,
} from "@/models";
import { restoreOfficialModels } from "@/lib/deletedModelsDb";
import { CAPACITY_META, isSttTransport } from "@/shared/constants/models";

export const dynamic = "force-dynamic";

// Whitelist capability keys to boolean values — ignore anything else
function sanitizeCaps(caps) {
  if (!caps || typeof caps !== "object") return null;
  const clean = {};
  for (const key of Object.keys(CAPACITY_META)) {
    if (typeof caps[key] === "boolean") clean[key] = caps[key];
  }
  return Object.keys(clean).length ? clean : null;
}

// Accepted STT transport markers live in the shared whitelist
// (src/shared/constants/models STT_TRANSPORT_META) — the dashboard transport
// select and this validator must agree on one set, so neither owns a copy.
// Unknown or mistyped values are silently dropped, the same policy
// sanitizeCaps applies to capability keys.
function sanitizeTransport(transport, type) {
  if (type !== "stt" || !isSttTransport(transport)) return null;
  return transport.trim();
}

function sanitizeUpstreamModelId(upstreamModelId) {
  if (typeof upstreamModelId !== "string") return null;
  const trimmed = upstreamModelId.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

// GET /api/models/custom - List all custom models
export async function GET() {
  try {
    const models = await getCustomModels();
    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching custom models:", error);
    return NextResponse.json({ error: "Failed to fetch custom models" }, { status: 500 });
  }
}

// POST /api/models/custom - Add single or batch custom models
export async function POST(request) {
  try {
    const body = await request.json();

    if (Array.isArray(body?.models)) {
      const deduped = new Map();
      for (const entry of body.models) {
        const entryAlias = typeof entry?.providerAlias === "string" && entry.providerAlias.trim()
          ? entry.providerAlias.trim()
          : (typeof body.providerAlias === "string" ? body.providerAlias.trim() : "");
        const id = typeof entry?.id === "string" ? entry.id.trim() : "";
        const type = (typeof entry?.type === "string" && entry.type.trim()) || body.type || "llm";
        if (!entryAlias || !id) continue;
        const cleanCaps = sanitizeCaps(entry?.caps);
        const cleanTransport = sanitizeTransport(entry?.transport, type);
        const cleanUpstreamModelId = sanitizeUpstreamModelId(entry?.upstreamModelId);
        const cleanName = typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
        deduped.set(`${entryAlias}|${id}|${type}`, {
          providerAlias: entryAlias,
          id,
          type,
          ...(cleanName ? { name: cleanName } : {}),
          ...(cleanCaps ? { caps: cleanCaps } : {}),
          ...(cleanTransport ? { transport: cleanTransport } : {}),
          ...(cleanUpstreamModelId ? { upstreamModelId: cleanUpstreamModelId } : {}),
        });
      }

      const normalized = Array.from(deduped.values());
      if (normalized.length === 0) {
        return NextResponse.json({ error: "At least one valid model with providerAlias and id required" }, { status: 400 });
      }

      const { addedCount, updatedCount } = await addCustomModelsBatch(normalized);
      const idsByAlias = new Map();
      for (const item of normalized) {
        const list = idsByAlias.get(item.providerAlias) || [];
        list.push(item.id);
        idsByAlias.set(item.providerAlias, list);
      }
      for (const [alias, ids] of idsByAlias.entries()) {
        await restoreOfficialModels(alias, ids);
      }

      return NextResponse.json({
        success: true,
        addedCount,
        updatedCount,
        count: normalized.length,
        models: normalized,
      });
    }

    const { providerAlias, id, type, name, caps, transport, upstreamModelId } = body || {};
    if (!providerAlias || !id) {
      return NextResponse.json({ error: "providerAlias and id required" }, { status: 400 });
    }
    const cleanCaps = sanitizeCaps(caps);
    const cleanTransport = sanitizeTransport(transport, type || "llm");
    const cleanUpstreamModelId = sanitizeUpstreamModelId(upstreamModelId);
    const added = await addCustomModel({
      providerAlias,
      id,
      type: type || "llm",
      name,
      ...(cleanCaps ? { caps: cleanCaps } : {}),
      ...(cleanTransport ? { transport: cleanTransport } : {}),
      ...(cleanUpstreamModelId ? { upstreamModelId: cleanUpstreamModelId } : {}),
    });
    await restoreOfficialModels(providerAlias, [id]);
    return NextResponse.json({ success: true, added });
  } catch (error) {
    console.log("Error adding custom model:", error);
    return NextResponse.json({ error: "Failed to add custom model" }, { status: 500 });
  }
}

// DELETE /api/models/custom?providerAlias=xxx&id=yyy&type=zzz OR ?providerAlias=xxx&all=true OR JSON batch { providerAlias, ids, type }
export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    const id = searchParams.get("id");
    const type = searchParams.get("type") || "llm";
    const all = searchParams.get("all") === "true";

    if (all) {
      if (!providerAlias) {
        return NextResponse.json({ error: "providerAlias required" }, { status: 400 });
      }
      await deleteCustomModelsForProvider({
        providerAlias,
        type: searchParams.has("type") ? type : undefined,
      });
      return NextResponse.json({ success: true });
    }

    if (!id) {
      const body = await request.json().catch(() => null);
      const batchAlias = body?.providerAlias || providerAlias;
      if (batchAlias && Array.isArray(body?.ids) && body.ids.length > 0) {
        const deletedCount = await deleteCustomModelsBatch({
          providerAlias: batchAlias,
          ids: body.ids,
          type: body.type || type,
        });
        return NextResponse.json({ success: true, deletedCount });
      }
    }

    if (!providerAlias || !id) {
      return NextResponse.json({ error: "providerAlias and id required" }, { status: 400 });
    }
    await deleteCustomModel({ providerAlias, id, type });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting custom model:", error);
    return NextResponse.json({ error: "Failed to delete custom model" }, { status: 500 });
  }
}
