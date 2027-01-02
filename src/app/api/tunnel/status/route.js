import { NextResponse } from "next/server";
import { getTunnelStatus, getTailscaleStatus, getDownloadStatus } from "@/lib/tunnel";
import { statusCache } from "../statusCache.js";

const STATUS_CACHE_TTL_MS = 3000; // coalesce rapid polls; underlying probes already cache 10s
const WARMING_CACHE_TTL_MS = 1000; // faster refresh while waiting for tunnel DNS propagation

export async function GET() {
  try {
    const cachedTunnel = statusCache.value?.tunnel;
    const ttl = cachedTunnel?.running && !cachedTunnel?.reachable
      ? WARMING_CACHE_TTL_MS
      : STATUS_CACHE_TTL_MS;
    let probes = statusCache.value;
    if (!probes || Date.now() - statusCache.fetchedAt >= ttl) {
      const [tunnel, tailscale] = await Promise.all([getTunnelStatus(), getTailscaleStatus()]);
      probes = { tunnel, tailscale };
      statusCache.value = probes;
      statusCache.fetchedAt = Date.now();
    }
    const download = getDownloadStatus();
    return NextResponse.json({ ...probes, download });
  } catch (error) {
    console.error("Tunnel status error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
