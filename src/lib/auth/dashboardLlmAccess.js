import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";

export const DASHBOARD_CLIENT_HEADER = "x-9r-dashboard-client";

function readAuthCookie(request) {
  const fromCookies = request?.cookies?.get?.("auth_token")?.value;
  if (fromCookies) return fromCookies;
  const cookieHeader = request?.headers?.get?.("cookie");
  if (typeof cookieHeader !== "string" || !cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)auth_token=([^;]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

function normalizeHost(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .split(",")[0]
    .trim()
    .toLowerCase()
    .replace(/:(?:80|443)$/, "");
}

function collectAllowedHosts(request) {
  const allowed = new Set();
  const hostHeader = normalizeHost(request?.headers?.get?.("host"));
  if (hostHeader) allowed.add(hostHeader);
  const forwardedHost = normalizeHost(request?.headers?.get?.("x-forwarded-host"));
  if (forwardedHost) allowed.add(forwardedHost);
  if (allowed.size === 0 && request?.url) {
    try {
      const fallbackHost = normalizeHost(new URL(request.url).host);
      if (fallbackHost) allowed.add(fallbackHost);
    } catch {}
  }
  return allowed;
}

function isSameOriginBrowserRequest(request) {
  const secFetchSite = String(request?.headers?.get?.("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const allowedHosts = collectAllowedHosts(request);
  const origin = request?.headers?.get?.("origin");
  if (origin) {
    try {
      const originHost = normalizeHost(new URL(origin).host);
      return Boolean(originHost && allowedHosts.has(originHost));
    } catch {
      return false;
    }
  }

  const referer = request?.headers?.get?.("referer");
  if (referer) {
    try {
      const refererHost = normalizeHost(new URL(referer).host);
      return Boolean(refererHost && allowedHosts.has(refererHost));
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Authorize internal same-origin Dashboard browser calls (e.g. Basic Chat)
 * against /v1/* and /api/v1/* endpoints without requiring a router API key.
 */
export async function hasDashboardLlmAccess(
  request,
  { settings, loadSettings, verifyToken = verifyDashboardAuthToken } = {}
) {
  if (!request || !isSameOriginBrowserRequest(request)) return false;

  const token = readAuthCookie(request);
  if (token && await verifyToken(token)) {
    return true;
  }

  if (request.headers?.get?.(DASHBOARD_CLIENT_HEADER) === "1") {
    const secFetchSite = String(request.headers?.get?.("sec-fetch-site") || "").trim().toLowerCase();
    const hasExplicitSameOriginProof =
      secFetchSite === "same-origin" ||
      Boolean(request.headers?.get?.("origin")) ||
      Boolean(request.headers?.get?.("referer"));
    if (!hasExplicitSameOriginProof) return false;

    const resolvedSettings = settings !== undefined
      ? settings
      : (typeof loadSettings === "function" ? await loadSettings() : null);
    return resolvedSettings?.requireLogin === false;
  }

  return false;
}
