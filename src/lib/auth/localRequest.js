import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

// Accepts a Host header, a URL hostname or a raw socket address. Splitting on the first
// colon only works for IPv4 and would reduce every IPv6 form to "", so a dual-stack
// listener handing back ::ffff:127.0.0.1 would not read as loopback.
export function isLoopbackHostname(h) {
  if (!h) return false;
  let name = String(h).trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end === -1) return false;
    name = name.slice(1, end);
  } else if (name.indexOf(":") !== -1 && name.indexOf(":") === name.lastIndexOf(":")) {
    name = name.slice(0, name.indexOf(":"));
  }
  if (name.startsWith("::ffff:")) name = name.slice(7);
  return LOOPBACK_HOSTS.has(name);
}

function isLoopbackPeer(request) {
  if (hasTrustedPeerHeaders(request)) {
    return isLoopbackHostname(request.headers.get("x-9r-real-ip"));
  }
  // Bare `next dev` forks its server, so the wrapper never loads and no peer address
  // reaches us. Host is spoofable, so this stays confined to development.
  if (process.env.NODE_ENV === "development") {
    return isLoopbackHostname(request.headers.get("host"));
  }
  return false;
}

export function isLocalRequest(request) {
  // Stamped by custom-server.js when forwarding headers exist: request came through
  // a reverse proxy, so the loopback socket is the proxy hop, not the end-user.
  if (request.headers.get("x-9r-via-proxy")) return false;
  if (!isLoopbackPeer(request)) return false;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * Stricter localhost check for credential-revealing dashboard APIs.
 * Rejects missing requests, reverse-proxy/tunnel headers, and non-loopback Host
 * on top of isLocalRequest's unspoofable peer-socket check.
 *
 * Note: In Next.js 16 standalone (`base-server.js` + `HOSTNAME=0.0.0.0`):
 * - `custom-server.js` runs first, strips client `x-forwarded-for`, and stamps
 *   `x-9r-via-proxy=1` whenever the client/proxy actually sent forwarding headers.
 * - Next.js then populates `x-forwarded-for ??= socket.remoteAddress` (loopback
 *   for local clients) and `x-forwarded-host ??= host`, and sets `request.url`
 *   to `http://0.0.0.0:<port>/...`.
 */
export function isLocalhostDashboardRequest(request) {
  if (!request || !isLocalRequest(request)) return false;
  if (
    request.headers?.get("x-real-ip") ||
    request.headers?.get("forwarded") ||
    request.headers?.get("cf-connecting-ip")
  ) {
    return false;
  }
  const forwardedFor = request.headers?.get("x-forwarded-for");
  if (forwardedFor) {
    const ips = forwardedFor.split(",").map((part) => part.trim()).filter(Boolean);
    if (ips.length === 0 || ips.some((ip) => !isLoopbackHostname(ip))) {
      return false;
    }
  }
  const forwardedHost = request.headers?.get("x-forwarded-host");
  if (forwardedHost && !isLoopbackHostname(forwardedHost)) return false;

  const host = request.headers?.get("host");
  if (host) {
    return isLoopbackHostname(host);
  }
  if (request.url) {
    try {
      const hostname = new URL(request.url).hostname;
      if (hostname && !isLoopbackHostname(hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}
