"use strict";

// Rewrite Antigravity IDE markers on generation requests so upstream AG 2.x
// backend accepts them. Catalog and other passthrough requests retain the
// client's current identity. Hardcoded MVP — toggle/version configurable later.

// Single source of truth for the impersonated client identity. This module is
// copied verbatim into the standalone/CLI MITM bundle, so it must stay
// import-free — open-sse/providers/shared.js imports FROM here, never the
// reverse.
//
// Official Antigravity Hub Desktop fingerprint captured from the Windows x64
// binary on this machine (2.36.0, cl=1031268331). Always lock to the Windows
// profile even when 9router runs on another OS.
const DEFAULT_ANTIGRAVITY_IDE_VERSION = "2.36.0";
const DEFAULT_ANTIGRAVITY_IDE_BUILD_CL = "1031268331";
const ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED = true;

const ANTIGRAVITY_UA_HUB_PREFIX = "antigravity/hub/";
const ANTIGRAVITY_UA_BARE_PREFIX = "antigravity/";
const ANTIGRAVITY_OS_TYPE = "windows";
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CL_RE = /^\d+$/;
const ASAR_HEADER_LIMIT_BYTES = 16 * 1024 * 1024;

function resolveWindowsArch() {
  if (typeof process !== "undefined" && process.platform === "win32") {
    if (process.arch === "arm64") return "arm64";
    if (process.arch === "ia32") return "386";
  }
  return "amd64";
}

function readPackageVersionFromAsar(fs, asarPath) {
  let fd;
  try {
    if (!fs.existsSync(asarPath)) return null;
    fd = fs.openSync(asarPath, "r");
    const prefix = Buffer.allocUnsafe(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) return null;

    const headerSize = prefix.readUInt32LE(12);
    if (!headerSize || headerSize > ASAR_HEADER_LIMIT_BYTES) return null;

    const headerBuf = Buffer.allocUnsafe(headerSize);
    if (fs.readSync(fd, headerBuf, 0, headerSize, 16) < headerSize) return null;

    const header = JSON.parse(headerBuf.toString("utf8"));
    const pkgEntry = header?.files?.["package.json"];
    const size = Number(pkgEntry?.size);
    const offset = Number(pkgEntry?.offset);
    if (!Number.isFinite(size) || !Number.isFinite(offset) || size <= 0 || size > 1024 * 1024) {
      return null;
    }

    const dataOffset = 16 + ((headerSize + 3) & ~3);
    const pkgBuf = Buffer.allocUnsafe(size);
    if (fs.readSync(fd, pkgBuf, 0, size, dataOffset + offset) < size) return null;

    const pkg = JSON.parse(pkgBuf.toString("utf8"));
    const version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
    return VERSION_RE.test(version) ? version : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readPackageVersionFromDir(fs, pkgPath) {
  try {
    if (!fs.existsSync(pkgPath)) return null;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
    return VERSION_RE.test(version) ? version : null;
  } catch {
    return null;
  }
}

function resolveInstalledAntigravityVersion(options = {}) {
  const env = options.env || (typeof process !== "undefined" ? process.env : undefined);
  const pinned = typeof env?.ANTIGRAVITY_IDE_VERSION === "string" ? env.ANTIGRAVITY_IDE_VERSION.trim() : "";
  if (VERSION_RE.test(pinned)) return pinned;

  // Browser bundles stub fs/path to false (next.config.mjs); skip disk reads there.
  if (typeof window !== "undefined") return DEFAULT_ANTIGRAVITY_IDE_VERSION;

  try {
    const fs = options.fs || require("fs");
    const path = options.path || require("path");
    if (typeof fs?.existsSync !== "function" || typeof path?.join !== "function") {
      return DEFAULT_ANTIGRAVITY_IDE_VERSION;
    }

    const installDirs = [];
    if (typeof options.installDir === "string" && options.installDir.trim()) {
      installDirs.push(options.installDir.trim());
    }
    if (env?.LOCALAPPDATA) {
      installDirs.push(path.join(env.LOCALAPPDATA, "Programs", "antigravity"));
    }
    if (env?.ProgramFiles) {
      installDirs.push(path.join(env.ProgramFiles, "antigravity"));
    }

    for (const dir of installDirs) {
      const unpackedVersion = readPackageVersionFromDir(fs, path.join(dir, "resources", "app", "package.json"));
      if (unpackedVersion) return unpackedVersion;
      const asarVersion = readPackageVersionFromAsar(fs, path.join(dir, "resources", "app.asar"));
      if (asarVersion) return asarVersion;
    }
  } catch {
    // Ignore probe errors and fall back to the bundled Windows Hub baseline.
  }

  return DEFAULT_ANTIGRAVITY_IDE_VERSION;
}

function resolveAntigravityBuildCl(version, env = typeof process !== "undefined" ? process.env : undefined) {
  const pinnedCl = typeof env?.ANTIGRAVITY_IDE_BUILD_CL === "string" ? env.ANTIGRAVITY_IDE_BUILD_CL.trim() : "";
  if (CL_RE.test(pinnedCl)) return pinnedCl;
  return version === DEFAULT_ANTIGRAVITY_IDE_VERSION ? DEFAULT_ANTIGRAVITY_IDE_BUILD_CL : "";
}

const ANTIGRAVITY_IDE_VERSION = resolveInstalledAntigravityVersion();
const ANTIGRAVITY_UA_ARCH = resolveWindowsArch();

function buildAntigravityPlatformSuffix(version = ANTIGRAVITY_IDE_VERSION) {
  const cl = resolveAntigravityBuildCl(version);
  const parts = [`os_type=${ANTIGRAVITY_OS_TYPE}`, `arch=${ANTIGRAVITY_UA_ARCH}`, "aidev_client"];
  if (cl) parts.push(`cl=${cl}`);
  return ` (${parts.join("; ")})`;
}

const ANTIGRAVITY_UA_PLATFORM_SUFFIX = buildAntigravityPlatformSuffix(ANTIGRAVITY_IDE_VERSION);

function buildAntigravityUserAgent(version = ANTIGRAVITY_IDE_VERSION) {
  return `${ANTIGRAVITY_UA_HUB_PREFIX}${version}${buildAntigravityPlatformSuffix(version)}`;
}

function shouldRewriteMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (String(metadata.ideName || "").toLowerCase() === "antigravity") return true;
  if (String(metadata.ideType || "").toUpperCase() === "ANTIGRAVITY") return true;
  return Object.prototype.hasOwnProperty.call(metadata, "ideVersion");
}

// Everything after the version token (e.g. " darwin/arm64") is preserved
// verbatim; an absent suffix yields "".
function trailingSuffix(userAgent, prefix) {
  const rest = userAgent.slice(prefix.length);
  const separatorIndex = rest.indexOf(" ");
  return separatorIndex === -1 ? "" : rest.slice(separatorIndex);
}

function rewriteAntigravityUserAgent(userAgent, version) {
  if (typeof userAgent !== "string") return userAgent;
  // Two branches, not one clever regex: the hub form must re-emit `hub/`
  // while the bare form must not, and no single template can produce both.
  if (userAgent.startsWith(ANTIGRAVITY_UA_HUB_PREFIX)) {
    return `${ANTIGRAVITY_UA_HUB_PREFIX}${version}${trailingSuffix(userAgent, ANTIGRAVITY_UA_HUB_PREFIX)}`;
  }
  if (userAgent.startsWith(ANTIGRAVITY_UA_BARE_PREFIX)) {
    return `${ANTIGRAVITY_UA_BARE_PREFIX}${version}${trailingSuffix(userAgent, ANTIGRAVITY_UA_BARE_PREFIX)}`;
  }
  return userAgent;
}

function applyAntigravityIdeVersionOverride(bodyBuffer, headers, requestUrl) {
  const isGenerationEndpoint = requestUrl?.includes(":generateContent") ||
    requestUrl?.includes(":streamGenerateContent");
  if (!ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED || !isGenerationEndpoint) {
    return { bodyBuffer, headers, applied: false, version: ANTIGRAVITY_IDE_VERSION };
  }

  const nextHeaders = { ...headers };
  const nextUserAgent = rewriteAntigravityUserAgent(nextHeaders["user-agent"], ANTIGRAVITY_IDE_VERSION);
  const userAgentChanged = nextUserAgent !== nextHeaders["user-agent"];
  if (userAgentChanged) nextHeaders["user-agent"] = nextUserAgent;

  try {
    const parsed = JSON.parse(bodyBuffer.toString());
    if (!shouldRewriteMetadata(parsed?.metadata)) {
      return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
    }

    parsed.metadata.ideVersion = ANTIGRAVITY_IDE_VERSION;
    const nextBodyBuffer = Buffer.from(JSON.stringify(parsed));
    return { bodyBuffer: nextBodyBuffer, headers: nextHeaders, applied: true, version: ANTIGRAVITY_IDE_VERSION };
  } catch {
    return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
  }
}

module.exports = {
  ANTIGRAVITY_IDE_VERSION,
  ANTIGRAVITY_UA_PLATFORM_SUFFIX,
  DEFAULT_ANTIGRAVITY_IDE_VERSION,
  applyAntigravityIdeVersionOverride,
  buildAntigravityUserAgent,
  readPackageVersionFromAsar,
  resolveInstalledAntigravityVersion,
  rewriteAntigravityUserAgent,
};
