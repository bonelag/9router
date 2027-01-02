import { beforeEach, describe, expect, it, vi } from "vitest";

const dnsState = vi.hoisted(() => ({
  osResolve4: vi.fn(),
  authResolve4: vi.fn(),
  publicResolve4: vi.fn(),
  publicResolveNs: vi.fn(),
  resolverInstances: [],
}));

vi.mock("dns", () => {
  class MockResolver {
    constructor() {
      this.servers = [];
      dnsState.resolverInstances.push(this);
    }

    setServers(servers) {
      this.servers = servers;
    }

    resolveNs(host) {
      return dnsState.publicResolveNs(host);
    }

    resolve4(host) {
      if (this.servers.includes("1.1.1.1")) {
        return dnsState.publicResolve4(host);
      }
      return dnsState.authResolve4(host, this.servers);
    }
  }

  return {
    default: {
      promises: {
        Resolver: MockResolver,
        resolve4: dnsState.osResolve4,
      },
    },
  };
});

const { resolveDns, isTryCloudflareHost } = await import(
  "../../src/lib/tunnel/shared/dnsResolver.js"
);

describe("tunnel dnsResolver authoritative-NS isolation", () => {
  beforeEach(() => {
    dnsState.osResolve4.mockReset();
    dnsState.authResolve4.mockReset();
    dnsState.publicResolve4.mockReset();
    dnsState.publicResolveNs.mockReset();
  });

  it("identifies *.trycloudflare.com hosts", () => {
    expect(isTryCloudflareHost("abc.trycloudflare.com")).toBe(true);
    expect(isTryCloudflareHost("ABC.TRYCLOUDFLARE.COM")).toBe(true);
    expect(isTryCloudflareHost("example.ts.net")).toBe(false);
  });

  it("queries authoritative NS only for *.trycloudflare.com and never touches 1.1.1.1 or OS DNS on NXDOMAIN", async () => {
    dnsState.publicResolveNs.mockResolvedValue(["kevin.ns.cloudflare.com"]);
    dnsState.publicResolve4.mockResolvedValue(["173.245.59.191"]);
    dnsState.authResolve4.mockRejectedValue(Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" }));

    const okBeforePublish = await resolveDns("test-sub.trycloudflare.com", 500);
    expect(okBeforePublish).toBe(false);
    expect(dnsState.osResolve4).not.toHaveBeenCalled();
    expect(dnsState.publicResolve4).not.toHaveBeenCalledWith("test-sub.trycloudflare.com");

    dnsState.authResolve4.mockResolvedValueOnce(["104.16.230.132"]);
    const okAfterPublish = await resolveDns("test-sub.trycloudflare.com", 500);
    expect(okAfterPublish).toBe(true);
    expect(dnsState.osResolve4).not.toHaveBeenCalled();
    expect(dnsState.publicResolve4).not.toHaveBeenCalledWith("test-sub.trycloudflare.com");
  });

  it("uses public DNS with OS fallback for non-trycloudflare hosts", async () => {
    dnsState.publicResolve4.mockRejectedValueOnce(new Error("ENOTFOUND"));
    dnsState.osResolve4.mockResolvedValueOnce(["100.64.0.1"]);

    const ok = await resolveDns("my-node.tail1234.ts.net", 500);
    expect(ok).toBe(true);
    expect(dnsState.publicResolve4).toHaveBeenCalledWith("my-node.tail1234.ts.net");
    expect(dnsState.osResolve4).toHaveBeenCalledWith("my-node.tail1234.ts.net");
  });
});
