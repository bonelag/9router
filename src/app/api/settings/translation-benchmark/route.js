import { NextResponse } from "next/server";
import { benchmarkAllEngines, DEFAULT_BENCHMARK_TEXT } from "open-sse/services/freeTranslator.js";
import { getSettings, updateSettings } from "@/lib/localDb";

export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const text =
      typeof body?.text === "string" && body.text.trim()
        ? body.text.trim().slice(0, 500)
        : DEFAULT_BENCHMARK_TEXT;
    const targetLang =
      typeof body?.targetLang === "string" && body.targetLang.trim()
        ? body.targetLang.trim()
        : "en";
    const rawTimeout = Number(body?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(1000, Math.min(15000, Math.floor(rawTimeout)))
      : 5000;
    const save = body?.save !== false;

    const results = await benchmarkAllEngines({
      text,
      targetLang,
      timeoutMs,
    });

    const sanitizedResults = results.map((r) => ({
      id: r.id,
      name: r.name,
      latencyMs: r.latencyMs,
      sample: typeof r.sample === "string" ? r.sample.slice(0, 240) : "",
      success: r.success === true,
      error: r.error ? String(r.error).slice(0, 240) : null,
    }));

    const fastestEngine = sanitizedResults.find((r) => r.success)?.id || null;
    const lastBenchmarkedAt = Date.now();

    if (save) {
      const settings = await getSettings();
      const currentTr = settings?.userMessageTranslation || {};
      await updateSettings({
        userMessageTranslation: {
          ...currentTr,
          benchmarks: sanitizedResults,
          lastBenchmarkedAt,
        },
      });
    }

    return NextResponse.json(
      {
        results: sanitizedResults,
        fastestEngine,
        lastBenchmarkedAt,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.log("Error benchmarking translation engines:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to benchmark translation engines" },
      { status: 500 }
    );
  }
}
