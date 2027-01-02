import { NextResponse } from "next/server";
import { listCloudflareZones, pickShortestRandomZone } from "@/lib/tunnel";

export async function POST(request) {
  try {
    const body = request ? await request.json().catch(() => ({})) : {};
    const zones = await listCloudflareZones({
      email: body?.email,
      apiKey: body?.apiKey,
    });
    const recommendedZone = zones.length > 0 ? pickShortestRandomZone(zones) : null;
    return NextResponse.json({
      zones,
      recommendedZoneId: recommendedZone?.id || "",
    });
  } catch (error) {
    console.error("Cloudflare zones scan error:", error);
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
}
