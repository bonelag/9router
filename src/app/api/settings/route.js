import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { approvedHeadroomUrl, assertPasswordUnchanged, configuredHeadroomUrl, PasswordChangedError, withoutPasswordInputs } from "@/lib/db/repos/settingsRepo.js";
import { getDashboardAuthSession, isPasswordSession, setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { isLocalDashboardRequest, requireDashboardApiAccess } from "@/dashboardGuard";
import { OidcConfigError, prepareOidcUpdate } from "@/lib/auth/oidc";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { FREE_ENGINES_ORDER, DEFAULT_TRANSLATION_SETTINGS } from "open-sse/services/translationEnginesMeta.js";
import { extractDashboardAuthToken, verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { isLocalhostDashboardRequest } from "@/lib/auth/localRequest";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

function publicSettings(settings) {
  const { password, oidcClientSecret, tunnelToken, cloudflareApiKey, ...safeSettings } = withoutPasswordInputs(settings);
  safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
  safeSettings.tunnelTokenConfigured = !!tunnelToken;
  safeSettings.cloudflareApiKeyConfigured = !!cloudflareApiKey;
  safeSettings.headroomUrl = configuredHeadroomUrl(safeSettings.headroomUrl);
  return safeSettings;
}

export async function GET(request) {
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const settings = await getSettings();
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    const isLocalhost = Boolean(request && isLocalhostDashboardRequest(request));
    const authToken = request ? extractDashboardAuthToken(request) : null;
    const isAuthenticated = Boolean(authToken && (await verifyDashboardAuthToken(authToken)));
    
    return NextResponse.json({ 
      ...publicSettings(settings),
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!settings.password,
      isLocalhost,
      isAuthenticated,
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch {
    console.error("Error getting settings");
    return NextResponse.json({ error: "Error getting settings" }, { status: 500, headers: SETTINGS_RESPONSE_HEADERS });
  }
}

const MAX_PROMPT_CONFIG_BYTES = 1024 * 1024;

function validatePromptConfig(config) {
  if (!Array.isArray(config?.presets) || typeof config.active !== "string") return "Invalid prompt presets";
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_PROMPT_CONFIG_BYTES) return "Prompt presets exceed 1 MB";

  const names = new Set();
  const hasText = value => typeof value === "string" && value.trim();
  for (const preset of config.presets) {
    if (!hasText(preset?.name) || preset.name !== preset.name.trim()) return "Enter a preset name";
    const key = preset.name.toLowerCase();
    if (names.has(key)) return "Preset names must be unique";
    names.add(key);
    if (typeof preset.system !== "string" || !Array.isArray(preset.pairs)) return "Invalid prompt preset";
    if (preset.pairs.some(pair => !hasText(pair?.user) || !hasText(pair?.assistant))) {
      return "Complete both messages in each pair";
    }
  }
  if (config.presets.length ? !config.presets.some(p => p.name === config.active) : config.active !== "") {
    return "Invalid active preset";
  }
  return null;
}

function validateUserMessageTranslation(raw, existing = DEFAULT_TRANSLATION_SETTINGS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Invalid userMessageTranslation settings" };
  }

  const base = {
    ...DEFAULT_TRANSLATION_SETTINGS,
    ...(existing && typeof existing === "object" ? existing : {}),
    providerEnabled: { ...(existing?.providerEnabled || {}) },
    benchmarks: Array.isArray(existing?.benchmarks) ? existing.benchmarks : [],
  };

  if (Object.hasOwn(raw, "mode")) {
    if (raw.mode !== "auto" && raw.mode !== "manual") {
      return { error: "Invalid translation mode (must be 'auto' or 'manual')" };
    }
    base.mode = raw.mode;
  }
  if (Object.hasOwn(raw, "engine")) {
    if (typeof raw.engine !== "string" || !FREE_ENGINES_ORDER.includes(raw.engine)) {
      return { error: "Unknown translation engine" };
    }
    base.engine = raw.engine;
  }
  if (Object.hasOwn(raw, "autoFallback")) {
    if (typeof raw.autoFallback !== "boolean") {
      return { error: "autoFallback must be a boolean" };
    }
    base.autoFallback = raw.autoFallback;
  }
  if (Object.hasOwn(raw, "targetLang")) {
    if (typeof raw.targetLang !== "string" || !raw.targetLang.trim() || raw.targetLang.trim().length > 16) {
      return { error: "Invalid targetLang" };
    }
    base.targetLang = raw.targetLang.trim();
  }
  if (Object.hasOwn(raw, "timeoutMs")) {
    const n = Number(raw.timeoutMs);
    if (!Number.isFinite(n) || n < 500 || n > 60000) {
      return { error: "timeoutMs must be between 500 and 60000" };
    }
    base.timeoutMs = Math.floor(n);
  }
  if (Object.hasOwn(raw, "providerEnabled")) {
    if (!raw.providerEnabled || typeof raw.providerEnabled !== "object" || Array.isArray(raw.providerEnabled)) {
      return { error: "providerEnabled must be a plain object" };
    }
    const cleanMap = {};
    for (const [k, v] of Object.entries(raw.providerEnabled)) {
      if (typeof k !== "string" || !k.trim()) continue;
      if (typeof v !== "boolean") {
        return { error: `providerEnabled[${k}] must be a boolean` };
      }
      if (v) cleanMap[k] = true;
    }
    base.providerEnabled = cleanMap;
  }
  if (Object.hasOwn(raw, "benchmarks")) {
    if (!Array.isArray(raw.benchmarks) || raw.benchmarks.length > 20) {
      return { error: "Invalid translation benchmarks array" };
    }
    base.benchmarks = raw.benchmarks
      .filter((b) => b && typeof b.id === "string" && FREE_ENGINES_ORDER.includes(b.id))
      .map((b) => ({
        id: b.id,
        name: typeof b.name === "string" ? b.name.slice(0, 80) : b.id,
        latencyMs: Number.isFinite(Number(b.latencyMs)) ? Math.max(0, Math.floor(Number(b.latencyMs))) : 0,
        sample: typeof b.sample === "string" ? b.sample.slice(0, 240) : "",
        success: b.success === true,
        error: typeof b.error === "string" ? b.error.slice(0, 240) : null,
      }));
  }
  if (Object.hasOwn(raw, "lastBenchmarkedAt")) {
    if (raw.lastBenchmarkedAt !== null && !Number.isFinite(Number(raw.lastBenchmarkedAt))) {
      return { error: "Invalid lastBenchmarkedAt timestamp" };
    }
    base.lastBenchmarkedAt = raw.lastBenchmarkedAt === null ? null : Math.floor(Number(raw.lastBenchmarkedAt));
  }

  return { value: base };
}

export async function PATCH(request) {
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return NextResponse.json({ error: "Invalid settings" }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    const { currentPassword, newPassword, ...body } = input;
    if ((currentPassword != null && typeof currentPassword !== "string") ||
        (newPassword != null && typeof newPassword !== "string")) {
      return NextResponse.json({ error: "Invalid password fields" }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    if (Object.hasOwn(body, "headroomUrl")) {
      const url = configuredHeadroomUrl(body.headroomUrl);
      if (!url) {
        return NextResponse.json({ error: "Use an HTTP(S) Headroom URL without credentials, query or fragment." }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
      }
      if (!await approvedHeadroomUrl(url) && !isLocalDashboardRequest(request)) {
        return NextResponse.json({ error: "Approve this URL on the 9Router host or set HEADROOM_URL on the server." }, { status: 403, headers: SETTINGS_RESPONSE_HEADERS });
      }
      body.headroomUrl = url;
    }
    if (body.customPromptConfig !== undefined) {
      const error = validatePromptConfig(body.customPromptConfig);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const { active, presets } = body.customPromptConfig;
      body.customPromptConfig = {
        active,
        presets: presets.map(({ name, system, pairs }) => ({
          name, system, pairs: pairs.map(({ user, assistant }) => ({ user, assistant })),
        })),
      };
    }
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }
    if (Object.hasOwn(body, "userMessageTranslation")) {
      const existingSettings = await getSettings();
      const { error: trErr, value: normalizedTr } = validateUserMessageTranslation(
        body.userMessageTranslation,
        existingSettings?.userMessageTranslation
      );
      if (trErr) return NextResponse.json({ error: trErr }, { status: 400 });
      body.userMessageTranslation = normalizedTr;
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    let currentHash;
    let renewSession = false;
    if (newPassword) {
      const settings = await getSettings();
      currentHash = settings.password ?? null;
      renewSession = isPasswordSession(await getDashboardAuthSession(request.cookies?.get("auth_token")?.value));

      // Verify current password if it exists
      if (currentHash) {
        if (!currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (currentPassword && currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(newPassword, salt);
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    if (body.clearCloudflareApiKey === true) {
      body.cloudflareApiKey = "";
      delete body.clearCloudflareApiKey;
    } else if (Object.prototype.hasOwnProperty.call(body, "cloudflareApiKey")) {
      if (!body.cloudflareApiKey || !String(body.cloudflareApiKey).trim()) {
        delete body.cloudflareApiKey;
      } else {
        body.cloudflareApiKey = String(body.cloudflareApiKey).trim();
      }
    }

    if (body.clearTunnelToken === true) {
      body.tunnelToken = "";
      delete body.clearTunnelToken;
    } else if (Object.prototype.hasOwnProperty.call(body, "tunnelToken")) {
      if (!body.tunnelToken || !String(body.tunnelToken).trim()) {
        delete body.tunnelToken;
      } else {
        body.tunnelToken = String(body.tunnelToken).trim();
      }
    }

    const validateOidc = await prepareOidcUpdate(body);
    const settings = await updateSettings(body, (current, next) => {
      if (newPassword) assertPasswordUnchanged(current, currentHash);
      validateOidc?.(current, next);
    });

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const response = NextResponse.json(publicSettings(settings), { headers: SETTINGS_RESPONSE_HEADERS });
    if (renewSession) await setDashboardAuthCookie(response.cookies, request, {}, body.password);
    return response;
  } catch (error) {
    if (error instanceof PasswordChangedError) {
      return NextResponse.json({ error: error.message }, { status: 409, headers: SETTINGS_RESPONSE_HEADERS });
    }
    if (error instanceof OidcConfigError) {
      return NextResponse.json({ error: error.message }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    console.error("Error updating settings");
    return NextResponse.json({ error: "Error updating settings" }, { status: 500, headers: SETTINGS_RESPONSE_HEADERS });
  }
}
