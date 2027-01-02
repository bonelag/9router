import crypto from "crypto";
import { getSettings, updateSettings } from "@/lib/localDb";
import { enableTunnel } from "./manager.js";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const CF_TIMEOUT_MS = 15000;
const SUBDOMAIN_CHARS = "abcdefghijkmnpqrstuvwxyz23456789";

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function randomShortCode(length = 4) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += SUBDOMAIN_CHARS[bytes[i] % SUBDOMAIN_CHARS.length];
  }
  return out;
}

export function buildCloudflareHeaders({ email, apiKey } = {}) {
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  const cleanEmail = typeof email === "string" ? email.trim() : "";
  if (!cleanKey) {
    throw createHttpError("Cloudflare Global API Key (or API Token) is required.", 400);
  }
  if (cleanEmail) {
    return {
      "X-Auth-Email": cleanEmail,
      "X-Auth-Key": cleanKey,
      "Content-Type": "application/json",
    };
  }
  return {
    Authorization: `Bearer ${cleanKey}`,
    "Content-Type": "application/json",
  };
}

async function cfRequest(path, { headers, method = "GET", body } = {}) {
  const response = await fetch(`${CF_API_BASE}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(CF_TIMEOUT_MS),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success === false) {
    const errors = Array.isArray(payload?.errors)
      ? payload.errors.map((e) => e?.message).filter(Boolean).join("; ")
      : "";
    const msg = errors || payload?.message || `Cloudflare API request failed (${response.status})`;
    const statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw createHttpError(msg, statusCode);
  }

  return payload;
}

export function pickShortestRandomZone(zones, randomFn = Math.random) {
  const valid = (Array.isArray(zones) ? zones : []).filter(
    (z) => z && typeof z.id === "string" && typeof z.name === "string" && z.accountId,
  );
  if (valid.length === 0) {
    throw createHttpError("No active domains found on this Cloudflare account.", 400);
  }

  const minLen = Math.min(...valid.map((z) => z.name.length));
  const shortestPool = valid.filter((z) => z.name.length <= minLen + 2);
  const idx = Math.min(shortestPool.length - 1, Math.max(0, Math.floor(randomFn() * shortestPool.length)));
  return shortestPool[idx];
}

export function sanitizeSubdomainLabel(raw, zoneName = "") {
  if (typeof raw !== "string") return "";
  let label = raw.trim().toLowerCase();
  if (!label) return "";

  label = label.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
  if (zoneName) {
    const suffix = `.${zoneName.toLowerCase()}`;
    if (label.endsWith(suffix)) {
      label = label.slice(0, -suffix.length);
    }
  }
  label = label.replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  if (label.length > 63) label = label.slice(0, 63).replace(/-+$/g, "");
  return label;
}

async function resolveCloudflareCredentials({ email, apiKey } = {}) {
  const settings = await getSettings();
  const effectiveKey = (typeof apiKey === "string" ? apiKey.trim() : "") || (settings?.cloudflareApiKey || "").trim();
  const hasEmailArg = typeof email === "string" && email.trim() !== "";
  const effectiveEmail = hasEmailArg
    ? email.trim()
    : (typeof apiKey === "string" && apiKey.trim() ? "" : (settings?.cloudflareEmail || "").trim());

  const headers = buildCloudflareHeaders({ email: effectiveEmail, apiKey: effectiveKey });
  return { email: effectiveEmail, apiKey: effectiveKey, headers };
}

export async function listCloudflareZones({ email, apiKey } = {}) {
  const { headers } = await resolveCloudflareCredentials({ email, apiKey });
  const zones = [];

  for (let page = 1; page <= 5; page++) {
    const data = await cfRequest(`/zones?status=active&per_page=50&page=${page}`, { headers });
    const list = Array.isArray(data?.result) ? data.result : [];
    for (const z of list) {
      if (!z?.id || !z?.name || !z?.account?.id) continue;
      zones.push({
        id: z.id,
        name: z.name,
        accountId: z.account.id,
        accountName: z.account.name || "",
        status: z.status || "active",
      });
    }
    const totalPages = Number(data?.result_info?.total_pages || 1);
    if (page >= totalPages || list.length === 0) break;
  }

  zones.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  return zones;
}

async function findDnsRecordsByName(zoneId, hostname, headers) {
  const data = await cfRequest(
    `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}`,
    { headers },
  );
  return Array.isArray(data?.result) ? data.result : [];
}

export async function autoSetupCloudflareTunnel({
  email,
  apiKey,
  zoneId,
  subdomain,
  localPort = 20128,
} = {}) {
  const { email: effectiveEmail, apiKey: effectiveKey, headers } = await resolveCloudflareCredentials({ email, apiKey });
  const zones = await listCloudflareZones({ email: effectiveEmail, apiKey: effectiveKey });

  let zone;
  if (zoneId && zoneId !== "auto") {
    zone = zones.find((z) => z.id === zoneId);
    if (!zone) {
      throw createHttpError("Selected Cloudflare domain was not found in active zones.", 400);
    }
  } else {
    zone = pickShortestRandomZone(zones);
  }

  let label = "";
  let existingCname = null;
  const hasExplicitSubdomain = typeof subdomain === "string" && subdomain.trim() !== "";

  if (hasExplicitSubdomain) {
    label = sanitizeSubdomainLabel(subdomain, zone.name);
    if (!label) {
      throw createHttpError("Invalid subdomain name. Use letters, numbers, or hyphens.", 400);
    }
    const hostnameCandidate = `${label}.${zone.name}`;
    const records = await findDnsRecordsByName(zone.id, hostnameCandidate, headers);
    const nonCname = records.find((r) => r.type && r.type !== "CNAME");
    if (nonCname) {
      throw createHttpError(
        `Hostname ${hostnameCandidate} already has an existing ${nonCname.type} record. Please choose a different subdomain.`,
        409,
      );
    }
    existingCname = records.find((r) => r.type === "CNAME") || null;
  } else {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidateLabel = `9r-${randomShortCode(4)}`;
      const candidateHost = `${candidateLabel}.${zone.name}`;
      const records = await findDnsRecordsByName(zone.id, candidateHost, headers);
      if (records.length === 0) {
        label = candidateLabel;
        break;
      }
    }
    if (!label) {
      throw createHttpError(`Could not find an unused random subdomain on ${zone.name}. Please specify one manually.`, 409);
    }
  }

  const hostname = `${label}.${zone.name}`;
  const tunnelName = `9router-${label}-${randomShortCode(4)}`;
  const tunnelSecret = crypto.randomBytes(32).toString("base64");

  const createdTunnel = await cfRequest(`/accounts/${encodeURIComponent(zone.accountId)}/cfd_tunnel`, {
    method: "POST",
    headers,
    body: {
      name: tunnelName,
      tunnel_secret: tunnelSecret,
      config_src: "cloudflare",
    },
  });

  const tunnelId = createdTunnel?.result?.id;
  if (!tunnelId) {
    throw createHttpError("Cloudflare did not return a tunnel ID.", 502);
  }

  let tunnelToken = typeof createdTunnel?.result?.token === "string" ? createdTunnel.result.token.trim() : "";
  if (!tunnelToken) {
    const tokenRes = await cfRequest(
      `/accounts/${encodeURIComponent(zone.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
      { headers },
    );
    tunnelToken = typeof tokenRes?.result === "string" ? tokenRes.result.trim() : "";
  }
  if (!tunnelToken) {
    throw createHttpError("Cloudflare did not return a tunnel token.", 502);
  }

  await cfRequest(
    `/accounts/${encodeURIComponent(zone.accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    {
      method: "PUT",
      headers,
      body: {
        config: {
          ingress: [
            { hostname, service: `http://127.0.0.1:${localPort}` },
            { service: "http_status:404" },
          ],
        },
      },
    },
  );

  const cnameBody = {
    type: "CNAME",
    name: hostname,
    content: `${tunnelId}.cfargotunnel.com`,
    ttl: 1,
    proxied: true,
  };

  if (existingCname?.id) {
    await cfRequest(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(existingCname.id)}`, {
      method: "PUT",
      headers,
      body: cnameBody,
    });
  } else {
    await cfRequest(`/zones/${encodeURIComponent(zone.id)}/dns_records`, {
      method: "POST",
      headers,
      body: cnameBody,
    });
  }

  await updateSettings({
    cloudflareEmail: effectiveEmail,
    cloudflareApiKey: effectiveKey,
    tunnelCloudflareZoneId: zone.id,
    tunnelCloudflareTunnelId: tunnelId,
  });

  const enableResult = await enableTunnel(localPort, {
    mode: "named",
    tunnelToken,
    customDomain: `https://${hostname}`,
  });

  return {
    ...enableResult,
    hostname,
    zoneId: zone.id,
    zoneName: zone.name,
    tunnelId,
    zones,
  };
}
