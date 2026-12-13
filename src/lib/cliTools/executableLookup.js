import fs from "fs/promises";
import path from "path";

const GLOBAL_STATE_KEY = "__nineRouterCliLookupState";
const DEFAULT_LOOKUP_TTL_MS = 30_000;
const DEFAULT_DIR_TTL_MS = 15_000;
const DEFAULT_STATUSES_TTL_MS = 15_000;

function getState() {
  if (!globalThis[GLOBAL_STATE_KEY]) {
    globalThis[GLOBAL_STATE_KEY] = {
      dirCache: new Map(), // dir -> { entries: Set<string>|null, lowerMap: Map<string, string>|null, expiresAt }
      lookupCache: new Map(), // cacheKey -> { value: string|null, expiresAt }
      statusesCache: null, // { value, expiresAt } | null
    };
  }
  return globalThis[GLOBAL_STATE_KEY];
}

async function readDirEntries(dir, dirTtlMs = DEFAULT_DIR_TTL_MS) {
  const state = getState();
  const now = Date.now();
  const cached = state.dirCache.get(dir);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  try {
    const names = await fs.readdir(dir);
    const entries = new Set(names);
    const lowerMap = new Map();
    for (let i = 0; i < names.length; i++) {
      const lower = names[i].toLowerCase();
      if (!lowerMap.has(lower)) lowerMap.set(lower, names[i]);
    }
    const record = { entries, lowerMap, expiresAt: now + dirTtlMs };
    state.dirCache.set(dir, record);
    return record;
  } catch {
    const record = { entries: null, lowerMap: null, expiresAt: now + dirTtlMs };
    state.dirCache.set(dir, record);
    return record;
  }
}

async function verifyExecutableFile(candidatePath, isWindows) {
  try {
    const stat = await fs.stat(candidatePath);
    if (!stat.isFile()) return false;
    if (!isWindows) {
      await fs.access(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure Node.js PATH executable lookup without spawning cmd.exe / where / which.
 * Returns the resolved executable path if found, or null otherwise.
 */
export async function findExecutableInPath(binaryName, options = {}) {
  if (!binaryName || typeof binaryName !== "string") return null;

  const {
    extraDirs = [],
    includeNpmGlobal = true,
    ttlMs = DEFAULT_LOOKUP_TTL_MS,
    pathEnv = process.env.PATH || process.env.Path || "",
    pathExtEnv = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.PS1",
    platform = process.platform,
    appData = process.env.APPDATA || "",
  } = options;

  const isWindows = platform === "win32";
  const dirs = [];
  const seenDirs = new Set();

  const pushDir = (d) => {
    if (!d) return;
    const trimmed = d.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed) return;
    const norm = isWindows ? trimmed.toLowerCase() : trimmed;
    if (seenDirs.has(norm)) return;
    seenDirs.add(norm);
    dirs.push(trimmed);
  };

  if (isWindows && includeNpmGlobal && appData) {
    pushDir(path.join(appData, "npm"));
  }
  for (const d of extraDirs) pushDir(d);
  for (const d of String(pathEnv).split(path.delimiter)) pushDir(d);

  const cacheKey = `${platform}|${binaryName}|${dirs.join(path.delimiter)}|${isWindows ? pathExtEnv : ""}`;
  const state = getState();
  const now = Date.now();

  if (ttlMs > 0) {
    const cached = state.lookupCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  const candidates = isWindows
    ? [
        binaryName,
        ...String(pathExtEnv)
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
          .map((ext) => `${binaryName}${ext.startsWith(".") ? ext : `.${ext}`}`),
      ]
    : [binaryName];

  let resolved = null;

  for (const dir of dirs) {
    const { entries, lowerMap } = await readDirEntries(dir, Math.min(ttlMs, DEFAULT_DIR_TTL_MS));
    if (!entries) continue;

    for (const candidateName of candidates) {
      let actualName = null;
      if (isWindows) {
        actualName = lowerMap?.get(candidateName.toLowerCase()) || null;
      } else if (entries.has(candidateName)) {
        actualName = candidateName;
      }

      if (!actualName) continue;
      const fullPath = path.join(dir, actualName);
      if (await verifyExecutableFile(fullPath, isWindows)) {
        resolved = fullPath;
        break;
      }
    }

    if (resolved) break;
  }

  if (ttlMs > 0) {
    state.lookupCache.set(cacheKey, { value: resolved, expiresAt: now + ttlMs });
  }
  return resolved;
}

export function invalidateExecutableCache(binaryName) {
  const state = getState();
  if (!binaryName) {
    state.dirCache.clear();
    state.lookupCache.clear();
    return;
  }
  state.dirCache.clear();
  for (const key of state.lookupCache.keys()) {
    if (key.includes(`|${binaryName}|`)) {
      state.lookupCache.delete(key);
    }
  }
}

export function getCliStatusesCache() {
  const state = getState();
  if (state.statusesCache && state.statusesCache.expiresAt > Date.now()) {
    return state.statusesCache.value;
  }
  return null;
}

export function setCliStatusesCache(value, ttlMs = DEFAULT_STATUSES_TTL_MS) {
  const state = getState();
  state.statusesCache = {
    value,
    expiresAt: Date.now() + ttlMs,
  };
}

export function invalidateCliStatusesCache() {
  const state = getState();
  state.statusesCache = null;
}
