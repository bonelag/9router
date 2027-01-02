import dns from "dns";

// Force public DNS to bypass OS negative cache (mDNSResponder holds NXDOMAIN)
const resolver = new dns.promises.Resolver();
resolver.setServers(["1.1.1.1", "1.0.0.1", "8.8.8.8"]);

const FALLBACK_TRYCF_NS_IPS = ["173.245.58.193", "173.245.59.191"];
const AUTH_NS_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedTryCfNs = { ips: null, fetchedAt: 0 };

export function isTryCloudflareHost(hostname) {
  return typeof hostname === "string" && hostname.toLowerCase().endsWith(".trycloudflare.com");
}

function tryWithTimeout(fn, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    Promise.resolve()
      .then(fn)
      .then(
        (res) => {
          clearTimeout(timer);
          resolve(Array.isArray(res) ? res.length > 0 : Boolean(res));
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        },
      );
  });
}

async function getTryCloudflareAuthResolver(timeoutMs) {
  const now = Date.now();
  if (!cachedTryCfNs.ips || now - cachedTryCfNs.fetchedAt >= AUTH_NS_CACHE_TTL_MS) {
    let ips = [];
    try {
      const nsHosts = await Promise.race([
        resolver.resolveNs("trycloudflare.com"),
        new Promise((_, rej) => setTimeout(() => rej(new Error("ns timeout")), timeoutMs)),
      ]);
      if (Array.isArray(nsHosts) && nsHosts.length > 0) {
        const resolved = await Promise.all(
          nsHosts.slice(0, 2).map((ns) =>
            Promise.race([
              resolver.resolve4(ns),
              new Promise((_, rej) => setTimeout(() => rej(new Error("ns ip timeout")), timeoutMs)),
            ]).catch(() => []),
          ),
        );
        ips = resolved.flat().filter(Boolean);
      }
    } catch {
      ips = [];
    }
    cachedTryCfNs = {
      ips: ips.length > 0 ? ips : FALLBACK_TRYCF_NS_IPS,
      fetchedAt: now,
    };
  }

  const authResolver = new dns.promises.Resolver();
  authResolver.setServers(cachedTryCfNs.ips);
  return authResolver;
}

// Query trycloudflare.com authoritative NS directly for *.trycloudflare.com so
// recursive resolvers (1.1.1.1 / 8.8.8.8) and OS DNS never cache a 60s NXDOMAIN
// while Cloudflare edge is still publishing a newly minted tunnel record.
// For other hosts (e.g. *.ts.net), try public DNS first and fall back to OS resolver.
export async function resolveDns(hostname, timeoutMs) {
  if (isTryCloudflareHost(hostname)) {
    const authResolver = await getTryCloudflareAuthResolver(timeoutMs);
    return tryWithTimeout(() => authResolver.resolve4(hostname), timeoutMs);
  }

  if (await tryWithTimeout(() => resolver.resolve4(hostname), timeoutMs)) return true;
  return tryWithTimeout(() => dns.promises.resolve4(hostname), timeoutMs);
}
