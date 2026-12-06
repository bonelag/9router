import { NextResponse } from "next/server";
import { reorderProviderNodes } from "@/models";

export const dynamic = "force-dynamic";

/**
 * PUT /api/provider-nodes/reorder - Persist custom provider display order
 */
export async function PUT(request) {
  try {
    const body = await request.json();
    const { orderedIds } = body || {};

    if (!Array.isArray(orderedIds)) {
      return NextResponse.json({ error: "orderedIds must be an array" }, { status: 400 });
    }

    const nodes = await reorderProviderNodes(orderedIds);
    return NextResponse.json({ nodes });
  } catch (error) {
    console.log("Error reordering provider nodes:", error);
    return NextResponse.json({ error: "Failed to reorder provider nodes" }, { status: 500 });
  }
}
