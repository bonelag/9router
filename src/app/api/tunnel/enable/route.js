import { NextResponse } from "next/server";
import { enableTunnel } from "@/lib/tunnel";
import { getSettings } from "@/lib/localDb";
import { configureTunnelMonitoring } from "@/shared/services/initializeApp";
import { clearTunnelStatusCache } from "../statusCache.js";

export async function POST(request) {
  try {
    const body = request ? await request.json().catch(() => ({})) : {};
    const result = await enableTunnel(20128, {
      mode: body?.mode,
      tunnelToken: body?.tunnelToken,
      customDomain: body?.customDomain,
    });
    clearTunnelStatusCache();
    getSettings()
      .then(configureTunnelMonitoring)
      .catch((error) => console.warn("Tunnel monitor start failed:", error.message));
    return NextResponse.json(result);
  } catch (error) {
    console.error("Tunnel enable error:", error);
    const status = error?.statusCode === 400 ? 400 : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
}
