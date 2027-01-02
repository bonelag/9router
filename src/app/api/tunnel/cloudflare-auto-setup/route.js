import { NextResponse } from "next/server";
import { autoSetupCloudflareTunnel } from "@/lib/tunnel";
import { getSettings } from "@/lib/localDb";
import { configureTunnelMonitoring } from "@/shared/services/initializeApp";
import { clearTunnelStatusCache } from "../statusCache.js";

export async function POST(request) {
  try {
    const body = request ? await request.json().catch(() => ({})) : {};
    const result = await autoSetupCloudflareTunnel({
      email: body?.email,
      apiKey: body?.apiKey,
      zoneId: body?.zoneId,
      subdomain: body?.subdomain,
      localPort: 20128,
    });
    clearTunnelStatusCache();
    getSettings()
      .then(configureTunnelMonitoring)
      .catch((error) => console.warn("Tunnel monitor start failed:", error.message));
    return NextResponse.json(result);
  } catch (error) {
    console.error("Cloudflare auto-setup error:", error);
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
}
