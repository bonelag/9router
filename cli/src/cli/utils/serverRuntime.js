const os = require("os");

/**
 * Determine whether the process runs on a headless Linux environment without a display server.
 */
function isHeadlessLinux(platform = process.platform, env = process.env) {
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/**
 * Determine whether the CLI is supervised by systemd, PM2, or explicit foreground mode.
 */
function isSupervisedProcess(env = process.env) {
  return Boolean(
    env.INVOCATION_ID ||
    env.PM2_HOME ||
    env.pm_id ||
    env.NINEROUTER_FOREGROUND === "1"
  );
}

/**
 * Resolve V8 max old space size (MB) based on env override or host RAM.
 */
function resolveMaxOldSpaceMb({ env = process.env, totalMemBytes = os.totalmem() } = {}) {
  const parsed = parseInt(String(env.NINEROUTER_MAX_OLD_SPACE_SIZE || ""), 10);
  if (Number.isInteger(parsed) && parsed >= 128) {
    return parsed;
  }
  return totalMemBytes <= 2.5 * 1024 * 1024 * 1024 ? 384 : 512;
}

/**
 * Build Node CLI arguments for spawning the Next.js server with bounded heap defaults.
 */
function buildServerNodeArgs(serverPath, { env = process.env, totalMemBytes = os.totalmem() } = {}) {
  const nodeOpts = String(env.NODE_OPTIONS || "");
  const args = [];
  if (!/--max-old-space-size\b/.test(nodeOpts)) {
    args.push(`--max-old-space-size=${resolveMaxOldSpaceMb({ env, totalMemBytes })}`);
  }
  if (!/--max-semi-space-size\b/.test(nodeOpts)) {
    args.push("--max-semi-space-size=8");
  }
  args.push(serverPath);
  return args;
}

/**
 * Build server process environment variables with Linux glibc arena capping.
 */
function buildServerEnv(baseEnv = process.env, { port, host, platform = process.platform } = {}) {
  const nextEnv = {
    ...baseEnv,
    PORT: String(port),
    HOSTNAME: host,
    NEXT_TELEMETRY_DISABLED: baseEnv.NEXT_TELEMETRY_DISABLED || "1",
  };
  if (platform === "linux" && !nextEnv.MALLOC_ARENA_MAX) {
    nextEnv.MALLOC_ARENA_MAX = "2";
  }
  return nextEnv;
}

module.exports = {
  isHeadlessLinux,
  isSupervisedProcess,
  resolveMaxOldSpaceMb,
  buildServerNodeArgs,
  buildServerEnv,
};
