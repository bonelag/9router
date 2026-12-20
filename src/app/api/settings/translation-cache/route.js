import { NextResponse } from "next/server";
import { getTranslationCacheStats, clearTranslationCache } from "@/lib/localDb";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const stats = await getTranslationCacheStats();
    return NextResponse.json(stats, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.log("Error reading translation cache stats:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to read translation cache stats" },
      { status: 500 }
    );
  }
}

export async function DELETE() {
  try {
    const cleared = await clearTranslationCache();
    return NextResponse.json(
      {
        success: true,
        cleared,
        count: 0,
        totalBytes: 0,
        retentionDays: 30,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.log("Error clearing translation cache:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to clear translation cache" },
      { status: 500 }
    );
  }
}
