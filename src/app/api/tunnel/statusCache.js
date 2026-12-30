// Survive hot reload; one cache per process. Only tunnel/tailscale probes are cached —
// download progress stays live so the enable/download UI updates smoothly.
export const statusCache = (global.__tunnelStatusCache ??= { value: null, fetchedAt: 0 });

export function clearTunnelStatusCache() {
  statusCache.value = null;
  statusCache.fetchedAt = 0;
}
