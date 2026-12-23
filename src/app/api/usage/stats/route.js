import { NextResponse } from "next/server";
import { getUsageStats, clearAllUsageStats } from "@/lib/usageDb";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });

    const result = await getUsageStats(period, keyId);
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    return Response.json(result);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    await clearAllUsageStats();
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[API] Failed to clear usage stats:", error);
    return NextResponse.json({ error: "Failed to clear usage stats" }, { status: 500 });
  }
}
