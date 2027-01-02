import { loadState, saveState } from "../shared/state.js";
import {
  spawnCloudflared,
  spawnQuickTunnel,
  killCloudflared,
  isCloudflaredRunning,
  setUnexpectedExitHandler,
} from "./cloudflared.js";
import { clearPid } from "./pid.js";
import { waitForHealth, probeUrlAlive } from "./healthCheck.js";
import { HEALTH_CHECK } from "./config.js";
import { getSettings, updateSettings } from "@/lib/localDb";

const svc = {
  cancelToken: { cancelled: false },
  spawnInProgress: false,
  lastRestartAt: 0,
  activeLocalPort: null,
  healthy: false,
  healthyUrl: "",
};

export function getTunnelService() { return svc; }
export function isTunnelManuallyDisabled() { return svc.cancelToken.cancelled; }
export function isTunnelReconnecting() { return svc.spawnInProgress; }

let onUnexpectedExit = null;
export function setTunnelUnexpectedExitCallback(cb) { onUnexpectedExit = cb; }

function throwIfCancelled(token) {
  if (token.cancelled) throw new Error("tunnel cancelled");
}

export function extractCloudflareTunnelToken(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.trim();
  if (!text) return "";

  const tokenFlagMatch = text.match(/(?:^|\s)--token(?:=|\s+)["']?([^\s"']+)["']?/i);
  if (tokenFlagMatch?.[1]) {
    text = tokenFlagMatch[1];
  } else if (/cloudflared(?:\.exe)?\b/i.test(text)) {
    const installMatch = text.match(/\binstall\s+["']?([^\s"']+)["']?/i);
    if (installMatch?.[1]) text = installMatch[1];
  }

  text = text.replace(/^["']+|["']+$/g, "").trim();
  return /^[A-Za-z0-9+/_=-]{20,}$/.test(text) ? text : "";
}

export function normalizeCustomDomainUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || !host.includes(".")) return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

function resolveTunnelMode(settings, options = {}) {
  if (options?.mode === "named" || options?.mode === "quick") return options.mode;
  if (options?.tunnelToken && String(options.tunnelToken).trim()) return "named";
  if (settings?.tunnelMode === "named") return "named";
  return "quick";
}

async function verifyEnabledUrl(tunnelUrl, token, timeoutMs) {
  try {
    await waitForHealth(tunnelUrl, token, {
      timeoutMs,
      isAlive: isCloudflaredRunning,
    });
    svc.healthy = true;
    svc.healthyUrl = tunnelUrl;
    console.log("[Tunnel] direct URL healthy");
    return true;
  } catch (healthErr) {
    throwIfCancelled(token);
    if (!isCloudflaredRunning()) throw healthErr;
    console.warn(`[Tunnel] URL not yet reachable from server (${healthErr.message}), returning URL for client probe`);
    return false;
  }
}

export async function enableTunnel(localPort = 20128, options = {}) {
  console.log(`[Tunnel] enable start (port=${localPort})`);
  svc.cancelToken = { cancelled: false };
  svc.activeLocalPort = localPort;
  svc.spawnInProgress = true;
  const token = svc.cancelToken;

  try {
    const settings = await getSettings();
    const mode = resolveTunnelMode(settings, options);
    const existing = loadState();

    if (mode === "named") {
      const hasInputToken = options?.tunnelToken !== undefined && String(options.tunnelToken).trim() !== "";
      const rawToken = hasInputToken ? options.tunnelToken : settings?.tunnelToken;
      const cleanToken = extractCloudflareTunnelToken(rawToken);
      if (!cleanToken) {
        const err = new Error("Valid Cloudflare Tunnel token is required.");
        err.statusCode = 400;
        throw err;
      }

      const hasInputDomain = options?.customDomain !== undefined && String(options.customDomain).trim() !== "";
      const rawDomain = hasInputDomain ? options.customDomain : settings?.tunnelCustomDomain;
      const customUrl = normalizeCustomDomainUrl(rawDomain);
      if (!customUrl) {
        const err = new Error("Valid custom domain (e.g. https://api.yourdomain.com) is required.");
        err.statusCode = 400;
        throw err;
      }

      const storedCleanToken = extractCloudflareTunnelToken(settings?.tunnelToken || "");
      if (
        isCloudflaredRunning() &&
        existing?.mode === "named" &&
        existing?.tunnelUrl === customUrl &&
        cleanToken === storedCleanToken &&
        await probeUrlAlive(customUrl)
      ) {
        svc.healthy = true;
        svc.healthyUrl = customUrl;
        console.log(`[Tunnel] named tunnel already running, reuse: ${customUrl}`);
        return {
          success: true,
          mode: "named",
          tunnelUrl: customUrl,
          publicUrl: customUrl,
          healthy: true,
          reachable: true,
          alreadyRunning: true,
        };
      }

      svc.healthy = false;
      svc.healthyUrl = "";
      killCloudflared(localPort);
      console.log("[Tunnel] killed existing cloudflared");
      throwIfCancelled(token);

      setUnexpectedExitHandler(() => {
        console.warn("[Tunnel] cloudflared exited unexpectedly, scheduling respawn");
        if (onUnexpectedExit) onUnexpectedExit();
      });

      await spawnCloudflared(cleanToken);
      console.log(`[Tunnel] named tunnel connected: ${customUrl}`);
      throwIfCancelled(token);

      saveState({ ...(existing || {}), mode: "named", tunnelUrl: customUrl });
      await updateSettings({
        tunnelEnabled: true,
        tunnelMode: "named",
        tunnelToken: cleanToken,
        tunnelCustomDomain: customUrl,
        tunnelUrl: customUrl,
      });

      const healthy = await verifyEnabledUrl(customUrl, token, HEALTH_CHECK.namedEnableTimeoutMs);
      console.log("[Tunnel] enable success (named)");
      return {
        success: true,
        mode: "named",
        tunnelUrl: customUrl,
        publicUrl: customUrl,
        healthy,
        reachable: healthy,
      };
    }

    if (isCloudflaredRunning() && existing?.mode !== "named") {
      if (existing?.tunnelUrl && await probeUrlAlive(existing.tunnelUrl)) {
        svc.healthy = true;
        svc.healthyUrl = existing.tunnelUrl;
        console.log(`[Tunnel] already running, reuse: ${existing.tunnelUrl}`);
        return {
          success: true,
          mode: "quick",
          tunnelUrl: existing.tunnelUrl,
          publicUrl: existing.tunnelUrl,
          healthy: true,
          reachable: true,
          alreadyRunning: true,
        };
      }
      console.log("[Tunnel] stale direct URL, respawn");
    }

    svc.healthy = false;
    svc.healthyUrl = "";
    killCloudflared(localPort);
    console.log("[Tunnel] killed existing cloudflared");
    throwIfCancelled(token);

    const onUrlUpdate = async (url) => {
      if (token.cancelled) return;
      console.log(`[Tunnel] url updated: ${url}`);
      svc.healthy = false;
      svc.healthyUrl = "";
      const latest = loadState();
      saveState({ ...(latest || {}), mode: "quick", tunnelUrl: url });
      await updateSettings({ tunnelEnabled: true, tunnelMode: "quick", tunnelUrl: url });
    };

    // Register exit handler BEFORE spawn so it fires even on early exit
    setUnexpectedExitHandler(() => {
      console.warn("[Tunnel] cloudflared exited unexpectedly, scheduling respawn");
      if (onUnexpectedExit) onUnexpectedExit();
    });

    const { tunnelUrl } = await spawnQuickTunnel(localPort, onUrlUpdate);
    console.log(`[Tunnel] spawned: ${tunnelUrl}`);
    throwIfCancelled(token);

    const publicUrl = tunnelUrl;
    saveState({ ...(existing || {}), mode: "quick", tunnelUrl });
    await updateSettings({ tunnelEnabled: true, tunnelMode: "quick", tunnelUrl });

    const healthy = await verifyEnabledUrl(tunnelUrl, token, HEALTH_CHECK.enableTimeoutMs);
    console.log("[Tunnel] enable success (quick)");
    return { success: true, mode: "quick", tunnelUrl, publicUrl, healthy, reachable: healthy };
  } catch (e) {
    // Suppress noise when spawn was deliberately killed (restart/disable superseded it)
    if (!/cloudflared killed|tunnel cancelled/.test(e.message)) {
      console.error(`[Tunnel] enable error: ${e.message}`);
    }
    throw e;
  } finally {
    svc.spawnInProgress = false;
  }
}

export async function disableTunnel() {
  console.log("[Tunnel] disable");
  // Abort any in-flight enable so it cannot resurrect state after we clear it
  svc.cancelToken.cancelled = true;
  setUnexpectedExitHandler(null);

  try { killCloudflared(svc.activeLocalPort); } catch (e) { console.warn(`[Tunnel] kill warn: ${e.message}`); }
  clearPid();

  const state = loadState();
  if (state) saveState({ ...state, tunnelUrl: null });

  await updateSettings({ tunnelEnabled: false, tunnelUrl: "" });
  // Force-clear flags so a subsequent enable is not blocked by a stuck spawnInProgress
  svc.spawnInProgress = false;
  svc.activeLocalPort = null;
  svc.healthy = false;
  svc.healthyUrl = "";
  return { success: true };
}

export async function getTunnelStatus() {
  const settings = await getSettings();
  const settingsEnabled = settings.tunnelEnabled === true;
  const state = loadState();
  const mode = state?.mode || settings.tunnelMode || "quick";
  const tunnelUrl = state?.tunnelUrl || settings.tunnelUrl || "";
  const publicUrl = tunnelUrl;

  // Lazy: skip PID probe entirely when user disabled tunnel
  const running = settingsEnabled ? isCloudflaredRunning() : false;
  let reachable = false;
  if (settingsEnabled && running && tunnelUrl) {
    if (svc.healthy && svc.healthyUrl === tunnelUrl) {
      reachable = true;
    } else {
      reachable = await probeUrlAlive(tunnelUrl);
      if (reachable) {
        svc.healthy = true;
        svc.healthyUrl = tunnelUrl;
      }
    }
  } else if (!running || !tunnelUrl) {
    svc.healthy = false;
    svc.healthyUrl = "";
  }

  return {
    enabled: settingsEnabled && running,
    settingsEnabled,
    mode,
    customDomain: settings.tunnelCustomDomain || "",
    tokenConfigured: !!settings.tunnelToken,
    cloudflareEmail: settings.cloudflareEmail || "",
    cloudflareApiKeyConfigured: !!settings.cloudflareApiKey,
    tunnelUrl,
    publicUrl,
    running,
    reachable,
  };
}
