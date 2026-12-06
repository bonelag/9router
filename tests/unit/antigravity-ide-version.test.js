import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  ANTIGRAVITY_IDE_VERSION,
  DEFAULT_ANTIGRAVITY_IDE_VERSION,
  applyAntigravityIdeVersionOverride,
  readPackageVersionFromAsar,
  resolveInstalledAntigravityVersion,
} = require("../../src/mitm/antigravityIdeVersion.js");

function buildSyntheticAsar(pkgJson) {
  const pkgBuf = Buffer.from(JSON.stringify(pkgJson), "utf8");
  const headerJson = JSON.stringify({
    files: {
      "package.json": {
        size: pkgBuf.length,
        offset: "0",
      },
    },
  });
  const headerBuf = Buffer.from(headerJson, "utf8");
  const paddedHeaderSize = (headerBuf.length + 3) & ~3;
  const headerPad = Buffer.alloc(paddedHeaderSize - headerBuf.length);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedHeaderSize + 8, 4);
  prefix.writeUInt32LE(paddedHeaderSize + 4, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  return Buffer.concat([prefix, headerBuf, headerPad, pkgBuf]);
}

const CURRENT_VERSION = "2.22.0";

function makeRequest(metadata = { ideName: "antigravity", ideVersion: CURRENT_VERSION }) {
  const bodyBuffer = Buffer.from(JSON.stringify({ metadata, request: { contents: [] } }));
  const headers = {
    "content-type": "application/json",
    "content-length": String(bodyBuffer.length),
    "user-agent": `antigravity/${CURRENT_VERSION}`,
  };
  return { bodyBuffer, headers };
}

describe("Antigravity IDE version override", () => {
  it("preserves catalog request identity and bytes", () => {
    const { bodyBuffer, headers } = makeRequest();

    const result = applyAntigravityIdeVersionOverride(
      bodyBuffer,
      headers,
      "/v1internal:fetchAvailableModels"
    );

    expect(result.applied).toBe(false);
    expect(result.bodyBuffer).toBe(bodyBuffer);
    expect(result.headers).toBe(headers);
    expect(result.headers["user-agent"]).toBe(`antigravity/${CURRENT_VERSION}`);
    expect(JSON.parse(result.bodyBuffer.toString()).metadata.ideVersion).toBe(CURRENT_VERSION);
    expect(result.headers["content-length"]).toBe(String(bodyBuffer.length));
  });

  it.each([":generateContent", ":streamGenerateContent"])(
    "rewrites identity for %s requests",
    (endpoint) => {
      const { bodyBuffer, headers } = makeRequest();

      const result = applyAntigravityIdeVersionOverride(
        bodyBuffer,
        headers,
        `/v1internal/models/gemini-3.7-flash-tiered${endpoint}`
      );

      expect(result.applied).toBe(true);
      expect(result.bodyBuffer).not.toBe(bodyBuffer);
      expect(result.headers["user-agent"]).toBe(`antigravity/${ANTIGRAVITY_IDE_VERSION}`);
      expect(JSON.parse(result.bodyBuffer.toString()).metadata.ideVersion).toBe(ANTIGRAVITY_IDE_VERSION);
    }
  );

  it("preserves malformed non-generation request content byte-for-byte", () => {
    const bodyBuffer = Buffer.from([0xff, 0x00, 0x7b, 0x6e, 0x6f, 0x74, 0x2d, 0x6a, 0x73, 0x6f, 0x6e]);
    const headers = {
      "content-type": "application/octet-stream",
      "content-length": String(bodyBuffer.length),
      "user-agent": `antigravity/${CURRENT_VERSION}`,
    };

    const result = applyAntigravityIdeVersionOverride(bodyBuffer, headers, "/v1internal:loadCodeAssist");

    expect(result.applied).toBe(false);
    expect(result.bodyBuffer).toBe(bodyBuffer);
    expect(result.headers).toBe(headers);
  });

  it("does not synthesize missing Antigravity identity", () => {
    const bodyBuffer = Buffer.from(JSON.stringify({ metadata: {}, request: { contents: [] } }));
    const headers = { "content-type": "application/json", "content-length": String(bodyBuffer.length) };

    const result = applyAntigravityIdeVersionOverride(
      bodyBuffer,
      headers,
      "/v1internal/models/gemini-3.7-flash-tiered:generateContent"
    );

    expect(result.applied).toBe(false);
    expect(result.bodyBuffer).toBe(bodyBuffer);
    expect(result.headers).toEqual(headers);
    expect(result.headers).not.toHaveProperty("user-agent");
    expect(JSON.parse(result.bodyBuffer.toString()).metadata).not.toHaveProperty("ideVersion");
  });

  it("rewrites Windows Hub User-Agent while preserving trailing cl/platform metadata", () => {
    const bodyBuffer = Buffer.from(JSON.stringify({
      metadata: { ideType: "ANTIGRAVITY", platform: "WINDOWS_AMD64", ideVersion: "2.34.0" },
      request: { contents: [] },
    }));
    const headers = {
      "content-type": "application/json",
      "content-length": String(bodyBuffer.length),
      "user-agent": "antigravity/hub/2.34.0 (os_type=windows; arch=amd64; aidev_client; cl=999999)",
    };

    const result = applyAntigravityIdeVersionOverride(
      bodyBuffer,
      headers,
      "/v1internal/models/gemini-3.8-flash-medium:streamGenerateContent"
    );

    expect(result.applied).toBe(true);
    expect(result.headers["user-agent"]).toBe(
      `antigravity/hub/${ANTIGRAVITY_IDE_VERSION} (os_type=windows; arch=amd64; aidev_client; cl=999999)`
    );
    expect(JSON.parse(result.bodyBuffer.toString()).metadata.ideVersion).toBe(ANTIGRAVITY_IDE_VERSION);
  });

  it("resolves version from unpacked package.json, ASAR archive, env override, and defaults to 2.36.0", () => {
    expect(DEFAULT_ANTIGRAVITY_IDE_VERSION).toBe("2.36.0");

    expect(resolveInstalledAntigravityVersion({
      env: { ANTIGRAVITY_IDE_VERSION: "2.40.1" },
      installDir: "C:\\non-existent-antigravity-dir",
    })).toBe("2.40.1");

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag-ver-test-"));
    try {
      const asarDir = path.join(tmpRoot, "asar-only");
      fs.mkdirSync(path.join(asarDir, "resources"), { recursive: true });
      const asarPath = path.join(asarDir, "resources", "app.asar");
      fs.writeFileSync(asarPath, buildSyntheticAsar({ name: "antigravity", version: "2.37.1" }));

      expect(readPackageVersionFromAsar(fs, asarPath)).toBe("2.37.1");
      expect(resolveInstalledAntigravityVersion({ env: {}, installDir: asarDir })).toBe("2.37.1");

      const unpackedDir = path.join(tmpRoot, "unpacked");
      fs.mkdirSync(path.join(unpackedDir, "resources", "app"), { recursive: true });
      fs.writeFileSync(
        path.join(unpackedDir, "resources", "app", "package.json"),
        JSON.stringify({ name: "antigravity", version: "2.38.2" })
      );
      expect(resolveInstalledAntigravityVersion({ env: {}, installDir: unpackedDir })).toBe("2.38.2");

      expect(resolveInstalledAntigravityVersion({
        env: {},
        installDir: path.join(tmpRoot, "missing"),
      })).toBe(DEFAULT_ANTIGRAVITY_IDE_VERSION);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
