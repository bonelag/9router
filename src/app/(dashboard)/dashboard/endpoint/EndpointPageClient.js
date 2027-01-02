"use client";

import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import { Card, Button, Input, Modal, CardSkeleton, Toggle, ConfirmModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import {
  TUNNEL_BENEFITS,
  TUNNEL_PING_INTERVAL_MS,
  TUNNEL_PING_MAX_MS,
  STATUS_POLL_FAST_MS,
  REACHABLE_MISS_THRESHOLD,
  CLIENT_PING_FAST_MS,
} from "./endpointConstants";
import { clientPingUrl, clientPingAny } from "./endpointPing";
import useSettingsStore from "@/store/settingsStore";
import { useNotificationStore } from "@/store/notificationStore";
import { getCached, setCached, fetchJsonCached } from "@/shared/utils/clientCache";
import EndpointRow from "./components/EndpointRow";
import StatusAlert from "./components/StatusAlert";
import Tooltip from "./components/Tooltip";
import SecurityWarning from "./components/SecurityWarning";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import KeyAccessControls, { KeyAccessSummary } from "./components/KeyAccessControls";
import { keyEditPatch } from "./components/keyAccessDraft";
import styles from "./components/KeyEditor.module.css";
import KeyLimitFields, { limitFormFromKey, limitFormError, limitPayloadFromForm } from "./components/KeyLimitFields";
import { KeyLimitBadge, KeyLimitMeter } from "./components/KeyLimitStatus";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";
const emptySubscribe = () => () => {};
const getIsRemoteHostSnapshot = () =>
  typeof window !== "undefined" && !["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
const getBaseUrlSnapshot = () =>
  typeof window !== "undefined" ? `${window.location.origin}/v1` : "/v1";
const isTryCloudflareUrl = (url) =>
  typeof url === "string" && /\.trycloudflare\.com(?:\/|$)/i.test(url);

export default function APIPageClient({ machineId }) {
  const cachedKeysData = getCached("/api/keys");
  const cachedSettings = useSettingsStore.getState().settings;
  const cachedTunnelStatus = getCached("/api/tunnel/status");
  const notify = useNotificationStore();

  const [keys, setKeys] = useState(() => cachedKeysData?.keys || []);
  const [loading, setLoading] = useState(() => !cachedKeysData);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyLimits, setNewKeyLimits] = useState(() => limitFormFromKey(null));
  const [createError, setCreateError] = useState("");
  const [createdKey, setCreatedKey] = useState(null);
  const [savingKey, setSavingKey] = useState(false);
  const [editAccess, setEditAccess] = useState(KEY_ACCESS_UNRESTRICTED);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmState, setConfirmState] = useState(null);
  const [editKey, setEditKey] = useState(null);
  const [editName, setEditName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState("");
  const [editLimits, setEditLimits] = useState(() => limitFormFromKey(null));

  const [requireApiKey, setRequireApiKey] = useState(() => cachedSettings?.requireApiKey || false);
  const [requireLogin, setRequireLogin] = useState(() => cachedSettings ? cachedSettings.requireLogin !== false : true);
  const [hasPassword, setHasPassword] = useState(() => cachedSettings ? (cachedSettings.hasPassword || false) : true);
 const [tunnelDashboardAccess, setTunnelDashboardAccess] = useState(() => cachedSettings?.tunnelDashboardAccess || false);

 // Cloudflare Tunnel state
  const [tunnelChecking, setTunnelChecking] = useState(() => !cachedTunnelStatus);
  const [tunnelEnabled, setTunnelEnabled] = useState(() => !!(cachedTunnelStatus?.tunnel?.settingsEnabled ?? cachedTunnelStatus?.tunnel?.enabled));
  const [tunnelReachable, setTunnelReachable] = useState(false);
  const [tunnelUrl, setTunnelUrl] = useState(() => cachedTunnelStatus?.tunnel?.tunnelUrl || "");
  const [tunnelPublicUrl, setTunnelPublicUrl] = useState(() => cachedTunnelStatus?.tunnel?.publicUrl || "");
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelProgress, setTunnelProgress] = useState("");
  const [tunnelStatus, setTunnelStatus] = useState(null);
  const [tunnelSetupTab, setTunnelSetupTab] = useState("auto");
  const [tunnelMode, setTunnelMode] = useState(() =>
    cachedTunnelStatus?.tunnel?.mode || cachedSettings?.tunnelMode || "named"
  );
  const [tunnelCustomDomain, setTunnelCustomDomain] = useState(() =>
    cachedTunnelStatus?.tunnel?.customDomain || cachedSettings?.tunnelCustomDomain || ""
  );
  const [tunnelTokenInput, setTunnelTokenInput] = useState("");
  const [tunnelTokenConfigured, setTunnelTokenConfigured] = useState(() =>
    Boolean(cachedTunnelStatus?.tunnel?.tokenConfigured || cachedSettings?.tunnelTokenConfigured)
  );
  const [showTunnelToken, setShowTunnelToken] = useState(false);
  const [cfEmail, setCfEmail] = useState(() =>
    cachedTunnelStatus?.tunnel?.cloudflareEmail || cachedSettings?.cloudflareEmail || ""
  );
  const [cfApiKeyInput, setCfApiKeyInput] = useState("");
  const [cfApiKeyConfigured, setCfApiKeyConfigured] = useState(() =>
    Boolean(cachedTunnelStatus?.tunnel?.cloudflareApiKeyConfigured || cachedSettings?.cloudflareApiKeyConfigured)
  );
  const [showCfApiKey, setShowCfApiKey] = useState(false);
  const [cfZones, setCfZones] = useState([]);
  const [cfRecommendedZoneId, setCfRecommendedZoneId] = useState("");
  const [cfSelectedZoneId, setCfSelectedZoneId] = useState("auto");
  const [cfScanningZones, setCfScanningZones] = useState(false);
  const [cfSubdomainInput, setCfSubdomainInput] = useState("");
  const [tunnelModalError, setTunnelModalError] = useState("");
  const [showEnableTunnelModal, setShowEnableTunnelModal] = useState(false);
  const [showDisableTunnelModal, setShowDisableTunnelModal] = useState(false);

  // Tailscale state
  const [tsEnabled, setTsEnabled] = useState(() => !!(cachedTunnelStatus?.tailscale?.settingsEnabled ?? cachedTunnelStatus?.tailscale?.enabled));
  const [tsReachable, setTsReachable] = useState(false);
  const [tsUrl, setTsUrl] = useState(() => cachedTunnelStatus?.tailscale?.tunnelUrl || "");
  const [tsLoading, setTsLoading] = useState(false);
  const [tsProgress, setTsProgress] = useState("");
  const [tsStatus, setTsStatus] = useState(null);
  const [tsAuthUrl, setTsAuthUrl] = useState("");
  const [tsAuthLabel, setTsAuthLabel] = useState("");
  const [tsInstalled, setTsInstalled] = useState(null); // null=checking, true/false
  const [tsInstalling, setTsInstalling] = useState(false);
  const [tsInstallLog, setTsInstallLog] = useState([]);
  const [tsSudoPassword, setTsSudoPassword] = useState("");
  const [tsConnecting, setTsConnecting] = useState(false);
  const [showTsModal, setShowTsModal] = useState(false);
  const [showDisableTsModal, setShowDisableTsModal] = useState(false);
  const tsLogRef = useRef(null);

  // Debounce reachable=false: server may briefly return false during background refresh.
  // Only flip UI to "reconnecting" after N consecutive misses to avoid spinner flicker.
  const tunnelMissRef = useRef(0);
  const tsMissRef = useRef(0);
  // Browser-side reachable cache (independent of backend DNS quirks)
  const tunnelClientReachableRef = useRef(false);
  const tsClientReachableRef = useRef(false);
  // Track whether reachable=true was ever observed in this session.
  // Distinguishes "Checking..." (initial cold cache) from "Reconnecting..." (lost connection).
  const tunnelEverReachableRef = useRef(false);
  const tsEverReachableRef = useRef(false);
  const [tunnelEverReachable, setTunnelEverReachable] = useState(false);
  const [tsEverReachable, setTsEverReachable] = useState(false);

  // API key visibility toggle state
  const [visibleKeys, setVisibleKeys] = useState(new Set());

  // Client-side local/remote detection (UI hint only, not a security gate)
  const isRemoteHost = useSyncExternalStore(emptySubscribe, getIsRemoteHostSnapshot, () => false);

  const { copied, copy } = useCopyToClipboard();

  // Security gate: block remote exposure while dashboard uses default password or login is off.
  const isLoginUnsafe = !requireLogin || !hasPassword;
  const unsafeReason = !requireLogin
    ? "Enable \"Require login\" and set a custom password before activating the tunnel."
    : "Change the default dashboard password before activating the tunnel.";

  // Client-side reachable only (server no longer probes; watchdog handles backend health).
  // Miss-debounce: only flip to false after N consecutive misses.
  const updateReachable = useCallback((_unused, clientRef, missRef, setter, everRef, everSetter) => {
    const reachable = clientRef.current;
    if (reachable) {
      missRef.current = 0;
      setter(true);
      if (!everRef.current) {
        everRef.current = true;
        everSetter(true);
      }
    } else {
      missRef.current += 1;
      if (missRef.current >= REACHABLE_MISS_THRESHOLD) setter(false);
    }
  }, []);

  // Trust user intent (settingsEnabled): UI stays "enabled" while watchdog restarts process
  const syncTunnelStatus = useCallback(async () => {
    try {
      const statusRes = await fetch("/api/tunnel/status", { cache: "no-store" });
      if (!statusRes.ok) return;
      const data = await statusRes.json();
      const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
      const tUrl = data.tunnel?.tunnelUrl || "";
      setTunnelUrl(tUrl);
      setTunnelPublicUrl(data.tunnel?.publicUrl || "");
      setTunnelEnabled(tEnabled);
      if (data.tunnel?.tokenConfigured !== undefined) {
        setTunnelTokenConfigured(!!data.tunnel.tokenConfigured);
      }
      if (data.tunnel?.cloudflareApiKeyConfigured !== undefined) {
        setCfApiKeyConfigured(!!data.tunnel.cloudflareApiKeyConfigured);
      }
      if (tEnabled && data.tunnel?.reachable === true) {
        tunnelClientReachableRef.current = true;
        tunnelMissRef.current = 0;
        tunnelEverReachableRef.current = true;
        setTunnelEverReachable(true);
        setTunnelReachable(true);
      } else {
        if (!tEnabled || data.tunnel?.reachable === false) {
          tunnelClientReachableRef.current = false;
        }
        updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);
      }

      const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
      const tsUrlVal = data.tailscale?.tunnelUrl || "";
      setTsUrl(tsUrlVal);
      setTsEnabled(tsEn);
      updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
    } catch { /* ignore poll errors */ }
  }, [updateReachable]);

  const loadSettings = useCallback(async () => {
    try {
      const [settingsData, statusData] = await Promise.all([
        useSettingsStore.getState().fetchSettings(),
        fetchJsonCached("/api/tunnel/status", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null),
      ]);
      if (settingsData) {
        setRequireApiKey(settingsData.requireApiKey || false);
        setRequireLogin(settingsData.requireLogin !== false);
        setHasPassword(settingsData.hasPassword || false);
        setTunnelDashboardAccess(settingsData.tunnelDashboardAccess || false);
        if (settingsData.tunnelCustomDomain) setTunnelCustomDomain(settingsData.tunnelCustomDomain);
        if (settingsData.tunnelTokenConfigured !== undefined) {
          setTunnelTokenConfigured(!!settingsData.tunnelTokenConfigured);
        }
        if (settingsData.tunnelMode === "named" || settingsData.tunnelMode === "quick") {
          setTunnelMode(settingsData.tunnelMode);
        }
        if (settingsData.cloudflareEmail) setCfEmail((prev) => prev || settingsData.cloudflareEmail);
        if (settingsData.cloudflareApiKeyConfigured !== undefined) {
          setCfApiKeyConfigured(!!settingsData.cloudflareApiKeyConfigured);
        }
      }
      if (statusData) {
        const tEnabled = statusData.tunnel?.settingsEnabled ?? statusData.tunnel?.enabled ?? false;
        const tUrl = statusData.tunnel?.tunnelUrl || "";
        setTunnelUrl(tUrl);
        setTunnelPublicUrl(statusData.tunnel?.publicUrl || "");
        setTunnelEnabled(tEnabled);
        if (statusData.tunnel?.customDomain) setTunnelCustomDomain(statusData.tunnel.customDomain);
        if (statusData.tunnel?.tokenConfigured !== undefined) {
          setTunnelTokenConfigured(!!statusData.tunnel.tokenConfigured);
        }
        if (statusData.tunnel?.cloudflareEmail) setCfEmail((prev) => prev || statusData.tunnel.cloudflareEmail);
        if (statusData.tunnel?.cloudflareApiKeyConfigured !== undefined) {
          setCfApiKeyConfigured(!!statusData.tunnel.cloudflareApiKeyConfigured);
        }
        if (statusData.tunnel?.mode === "named" || (statusData.tunnel?.tokenConfigured && statusData.tunnel?.mode !== "quick")) {
          setTunnelMode("named");
        }
        if (tEnabled && statusData.tunnel?.reachable === true) {
          tunnelClientReachableRef.current = true;
          tunnelMissRef.current = 0;
          tunnelEverReachableRef.current = true;
          setTunnelEverReachable(true);
          setTunnelReachable(true);
        } else {
          if (!tEnabled || statusData.tunnel?.reachable === false) {
            tunnelClientReachableRef.current = false;
          }
          updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);
        }

        const tsEn = statusData.tailscale?.settingsEnabled ?? statusData.tailscale?.enabled ?? false;
        const tsUrlVal = statusData.tailscale?.tunnelUrl || "";
        setTsUrl(tsUrlVal);
        setTsEnabled(tsEn);
        updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
      }
    } catch (error) {
      console.log("Error loading settings:", error);
    } finally {
      setTunnelChecking(false);
    }
  }, [updateReachable]);

  const fetchData = useCallback(async ({ provisionDefault = false } = {}) => {
    try {
      const fetchKeys = async () => {
        const data = await fetchJsonCached("/api/keys", { force: true });
        if (!Array.isArray(data?.keys)) throw new Error("Invalid API key list");
        return data.keys;
      };

      let existing = await fetchKeys();
      // Auto-provision a default key for first-time users so the endpoint works out of the box.
      if (provisionDefault && existing.length === 0) {
        try {
          const createRes = await fetch("/api/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Default Key" }),
          });
          if (createRes.ok) existing = await fetchKeys();
        } catch { /* fall through to empty render */ }
      }
      setCached("/api/keys", { keys: existing });
      setKeys(existing);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  }, []);

  // Auto-scroll install log
  useEffect(() => {
    if (tsLogRef.current) tsLogRef.current.scrollTop = tsLogRef.current.scrollHeight;
  }, [tsInstallLog]);

  useEffect(() => {
    void (async () => {
      await Promise.all([fetchData({ provisionDefault: true }), loadSettings()]);
    })();
  }, [fetchData, loadSettings]);

  // Status poll: only while degraded (not yet reachable). Stop once healthy to avoid spam.
  // Visibility re-check: refresh once when tab becomes visible.
  useEffect(() => {
    const anyEnabled = tunnelEnabled || tsEnabled;
    if (!anyEnabled) return;
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    const allHealthy = tunnelHealthy && tsHealthy;
    const onVisible = () => { if (!document.hidden) syncTunnelStatus(); };
    document.addEventListener("visibilitychange", onVisible);
    if (allHealthy) return () => document.removeEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => { if (!document.hidden) syncTunnelStatus(); }, STATUS_POLL_FAST_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tunnelEnabled, tsEnabled, tunnelReachable, tsReachable, syncTunnelStatus]);

  // Browser-side periodic ping: probes tunnel/tailscale URLs directly so UI stays
  // "reachable" even when backend DNS (1.1.1.1) hiccups on *.ts.net or *.trycloudflare.com.
  // Adaptive: slow when healthy, fast when degraded; pause when tab hidden.
  useEffect(() => {
    const probeBoth = async () => {
      if (document.hidden) return;
      if (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) {
        const targetUrl = tunnelPublicUrl || tunnelUrl;
        if (!tunnelReachable && isTryCloudflareUrl(targetUrl)) {
          // Wait for backend authoritative-NS probe so browser/OS DNS does not cache 60s NXDOMAIN.
          tunnelClientReachableRef.current = false;
        } else {
          const ok = await clientPingAny(tunnelPublicUrl, tunnelUrl);
          tunnelClientReachableRef.current = ok;
          if (ok) { tunnelMissRef.current = 0; setTunnelReachable(true); if (!tunnelEverReachableRef.current) { tunnelEverReachableRef.current = true; setTunnelEverReachable(true); } }
          else { tunnelMissRef.current += 1; if (tunnelMissRef.current >= REACHABLE_MISS_THRESHOLD) setTunnelReachable(false); }
        }
      } else {
        tunnelClientReachableRef.current = false;
      }
      if (tsEnabled && tsUrl) {
        const ok = await clientPingUrl(tsUrl);
        tsClientReachableRef.current = ok;
        if (ok) { tsMissRef.current = 0; setTsReachable(true); if (!tsEverReachableRef.current) { tsEverReachableRef.current = true; setTsEverReachable(true); } }
        else { tsMissRef.current += 1; if (tsMissRef.current >= REACHABLE_MISS_THRESHOLD) setTsReachable(false); }
      } else {
        tsClientReachableRef.current = false;
      }
    };
    const anyEnabled = (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) || (tsEnabled && tsUrl);
    if (!anyEnabled) return;
    probeBoth();
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    if (tunnelHealthy && tsHealthy) return;
    const id = setInterval(probeBoth, CLIENT_PING_FAST_MS);
    return () => clearInterval(id);
  }, [tunnelEnabled, tunnelUrl, tunnelPublicUrl, tsEnabled, tsUrl, tunnelReachable, tsReachable]);

  const handleTunnelDashboardAccess = async (value) => {
    const prev = tunnelDashboardAccess;
    setTunnelDashboardAccess(value);
    const prevStore = useSettingsStore.getState().setLocalSettings({ tunnelDashboardAccess: value });
    try {
      const updated = await useSettingsStore.getState().patchSettings({ tunnelDashboardAccess: value });
      if (!updated) {
        setTunnelDashboardAccess(prev);
        if (prevStore) useSettingsStore.getState().setLocalSettings(prevStore);
        notify.error("Failed to update setting");
      }
    } catch (error) {
      setTunnelDashboardAccess(prev);
      if (prevStore) useSettingsStore.getState().setLocalSettings(prevStore);
      notify.error("Failed to update setting");
      console.log("Error updating tunnelDashboardAccess:", error);
    }
  };

  const handleRequireApiKey = async (value) => {
    const prev = requireApiKey;
    setRequireApiKey(value);
    const prevStore = useSettingsStore.getState().setLocalSettings({ requireApiKey: value });
    try {
      const updated = await useSettingsStore.getState().patchSettings({ requireApiKey: value });
      if (!updated) {
        setRequireApiKey(prev);
        if (prevStore) useSettingsStore.getState().setLocalSettings(prevStore);
        notify.error("Failed to update API key requirement");
      }
    } catch (error) {
      setRequireApiKey(prev);
      if (prevStore) useSettingsStore.getState().setLocalSettings(prevStore);
      notify.error("Failed to update API key requirement");
      console.log("Error updating requireApiKey:", error);
    }
  };

  // --- Cloudflare Tunnel handlers
  const handleScanCloudflareZones = async () => {
    const trimmedKey = cfApiKeyInput.trim();
    if (!trimmedKey && !cfApiKeyConfigured) {
      setTunnelModalError("Please enter your Cloudflare Global API Key (or API Token) before scanning domains.");
      return;
    }

    setTunnelModalError("");
    setCfScanningZones(true);
    try {
      const res = await fetch("/api/tunnel/cloudflare-zones", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: cfEmail.trim(),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTunnelModalError(data.error || "Failed to scan Cloudflare domains.");
        return;
      }
      const zones = Array.isArray(data.zones) ? data.zones : [];
      setCfZones(zones);
      setCfRecommendedZoneId(data.recommendedZoneId || "");
      if (zones.length === 0) {
        setTunnelModalError("No active domains found on this Cloudflare account.");
      }
    } catch (error) {
      setTunnelModalError(error.message || "Failed to scan Cloudflare domains.");
    } finally {
      setCfScanningZones(false);
    }
  };

  const handleAutoSetupTunnel = async () => {
    const trimmedKey = cfApiKeyInput.trim();
    if (!trimmedKey && !cfApiKeyConfigured) {
      setTunnelModalError("Please enter your Cloudflare Global API Key (or API Token).");
      return;
    }

    setTunnelModalError("");
    setShowEnableTunnelModal(false);
    setTunnelLoading(true);
    setTunnelStatus(null);
    setTunnelProgress("Scanning domains & creating Cloudflare tunnel...");

    let polling = true;
    const pollProgress = async () => {
      while (polling) {
        try {
          const r = await fetch("/api/tunnel/status");
          if (r.ok) {
            const s = await r.json();
            if (s.download?.downloading) {
              setTunnelProgress(`Downloading cloudflared... ${s.download.progress}%`);
            }
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    pollProgress();

    try {
      const res = await fetch("/api/tunnel/cloudflare-auto-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: cfEmail.trim(),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...(cfSelectedZoneId !== "auto" ? { zoneId: cfSelectedZoneId } : {}),
          ...(cfSubdomainInput.trim() ? { subdomain: cfSubdomainInput.trim() } : {}),
        }),
      });
      polling = false;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTunnelStatus({ type: "error", message: data.error || "Failed to auto-setup Cloudflare tunnel" });
        return;
      }

      const url = data.tunnelUrl;
      if (!url) {
        setTunnelStatus({ type: "error", message: "No tunnel URL returned" });
        return;
      }

      const publicUrl = data.publicUrl || url;
      setTunnelUrl(url);
      setTunnelPublicUrl(publicUrl);
      setTunnelCustomDomain(publicUrl);
      setTunnelMode("named");
      setTunnelTokenConfigured(true);
      setCfApiKeyConfigured(true);
      setCfApiKeyInput("");
      setShowCfApiKey(false);
      setCfSubdomainInput("");
      if (Array.isArray(data.zones)) setCfZones(data.zones);
      setTunnelEnabled(true);
      if (data.healthy === true) {
        tunnelClientReachableRef.current = true;
        tunnelMissRef.current = 0;
        tunnelEverReachableRef.current = true;
        setTunnelEverReachable(true);
        setTunnelReachable(true);
      } else {
        tunnelClientReachableRef.current = false;
        setTunnelReachable(false);
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      polling = false;
      setTunnelLoading(false);
      setTunnelProgress("");
    }
  };

  const handleEnableTunnel = async (modeOverride = null) => {
    const activeMode = modeOverride === "named" || modeOverride === "quick" ? modeOverride : tunnelMode;
    const trimmedDomain = tunnelCustomDomain.trim();
    const trimmedToken = tunnelTokenInput.trim();
    if (activeMode === "named") {
      if (!trimmedDomain) {
        setTunnelModalError("Please enter your custom domain (e.g. https://api.yourdomain.com)");
        return;
      }
      if (!trimmedToken && !tunnelTokenConfigured) {
        setTunnelModalError("Please paste your Cloudflare Tunnel token");
        return;
      }
    }

    setTunnelModalError("");
    setShowEnableTunnelModal(false);
    setTunnelLoading(true);
    setTunnelStatus(null);
    setTunnelProgress(activeMode === "named" ? "Connecting Named Tunnel..." : "Creating tunnel...");

    // Poll download progress while enable request is pending
    let polling = true;
    const pollProgress = async () => {
      while (polling) {
        try {
          const r = await fetch("/api/tunnel/status");
          if (r.ok) {
            const s = await r.json();
            if (s.download?.downloading) {
              setTunnelProgress(`Downloading cloudflared... ${s.download.progress}%`);
            } else if (polling) {
              setTunnelProgress(activeMode === "named" ? "Connecting Named Tunnel..." : "Creating tunnel...");
            }
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    pollProgress();

    try {
      const payload = activeMode === "named"
        ? {
            mode: "named",
            customDomain: trimmedDomain,
            ...(trimmedToken ? { tunnelToken: trimmedToken } : {}),
          }
        : { mode: "quick" };

      const res = await fetch("/api/tunnel/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      polling = false;
      const data = await res.json();
      if (!res.ok) {
        setTunnelStatus({ type: "error", message: data.error || "Failed to enable tunnel" });
        return;
      }

      const url = data.tunnelUrl;
      if (!url) {
        setTunnelStatus({ type: "error", message: "No tunnel URL returned" });
        return;
      }

      const publicUrl = data.publicUrl || url;
      setTunnelUrl(url);
      setTunnelPublicUrl(publicUrl);
      setTunnelMode(activeMode);
      setTunnelEnabled(true);
      setTunnelTokenInput("");
      setShowTunnelToken(false);
      if (data.mode === "named" || activeMode === "named") {
        setTunnelTokenConfigured(true);
        setTunnelCustomDomain(publicUrl);
      }
      if (data.healthy === true) {
        tunnelClientReachableRef.current = true;
        tunnelMissRef.current = 0;
        tunnelEverReachableRef.current = true;
        setTunnelEverReachable(true);
        setTunnelReachable(true);
      } else {
        tunnelClientReachableRef.current = false;
        setTunnelReachable(false);
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      polling = false;
      setTunnelLoading(false);
      setTunnelProgress("");
    }
  };

  const handleDisableTunnel = async () => {
    setTunnelLoading(true);
    setTunnelStatus(null);
    try {
      const res = await fetch("/api/tunnel/disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTunnelEnabled(false);
        setTunnelUrl("");
        setTunnelPublicUrl("");
        setTunnelReachable(false);
        setShowDisableTunnelModal(false);
        setTunnelStatus({ type: "success", message: "Tunnel disabled" });
      } else {
        setTunnelStatus({ type: "error", message: data.error || "Failed to disable tunnel" });
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      setTunnelLoading(false);
    }
  };

  // u2500u2500u2500 Tailscale handlers
  const checkTailscaleInstalled = async () => {
    setTsInstalled(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-check");
      if (res.ok) {
        const data = await res.json();
        setTsInstalled(data.installed);
        return data;
      }
    } catch { /* ignore */ }
    setTsInstalled(false);
    return { installed: false };
  };

  const handleInstallTailscale = async () => {
    setTsInstalling(true);
    setTsStatus(null);
    setTsInstallLog([]);
    try {
      const res = await fetch("/api/tunnel/tailscale-install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sudoPassword: tsSudoPassword }),
      });
      setTsSudoPassword("");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const lines = part.split("\n");
          let event = "progress";
          let data = null;
          for (const line of lines) {
            if (line.startsWith("event: ")) event = line.slice(7).trim();
            if (line.startsWith("data: ")) {
              try { data = JSON.parse(line.slice(6)); } catch { /* skip */ }
            }
          }
          if (!data) continue;
          if (event === "progress") {
            setTsInstallLog((prev) => [...prev.slice(-50), data.message]);
          } else if (event === "done") {
            setTsInstalled(true);
            setTsInstalling(false);
            setShowTsModal(false);
            handleConnectTailscale();
            return;
          } else if (event === "error") {
            setTsStatus({ type: "error", message: data.error || "Install failed" });
          }
        }
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsInstalling(false);
    }
  };

  // Ping Tailscale health until reachable
  const pingTsHealth = async (url) => {
    setTsProgress("Waiting for Tailscale ready...");
    const healthUrl = `${url}/api/health`;
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      try {
        const ping = await fetch(healthUrl, { mode: "no-cors", cache: "no-store" });
        if (ping.ok || ping.type === "opaque") return true;
      } catch { /* not ready yet */ }
    }
    return false;
  };

  // Show inline login button instead of auto-opening popup (browsers block popups
  // opened after async work because the user gesture is lost).
  const requestUserAuth = (url, label) => {
    setTsAuthUrl(url);
    setTsAuthLabel(label);
  };

  const clearUserAuth = () => {
    setTsAuthUrl("");
    setTsAuthLabel("");
  };

  const handleConnectTailscale = async () => {
    setShowTsModal(false);
    setTsConnecting(true);
    setTsLoading(true);
    setTsStatus(null);
    setTsProgress("Connecting...");
    clearUserAuth();
    try {
      const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
      const data = await res.json();

      if (res.ok && data.success) {
        setTsUrl(data.tunnelUrl || "");
        const reachable = await pingTsHealth(data.tunnelUrl);
        setTsEnabled(true);
        setTsStatus(reachable ? null : { type: "warning", message: "Connected but not reachable yet." });
        return;
      }

      if (data.needsLogin && data.authUrl) {
        requestUserAuth(data.authUrl, "Open Login Page");
        setTsProgress("Login required — click \"Open Login Page\" to continue");
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const r2 = await fetch("/api/tunnel/tailscale-check");
            if (r2.ok) {
              const check = await r2.json();
              if (check.loggedIn) {
                clearUserAuth();
                setTsProgress("Starting funnel...");
                const res2 = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
                const data2 = await res2.json();
                if (res2.ok && data2.success) {
                  setTsUrl(data2.tunnelUrl || "");
                  const ok2 = await pingTsHealth(data2.tunnelUrl);
                  setTsEnabled(true);
                  setTsStatus(ok2 ? null : { type: "warning", message: "Connected but not reachable yet." });
                } else if (data2.funnelNotEnabled && data2.enableUrl) {
                  await pollFunnelEnable(data2.enableUrl);
                } else {
                  setTsStatus({ type: "error", message: data2.error || "Failed to start funnel" });
                }
                return;
              }
            }
          } catch { /* retry */ }
        }
        clearUserAuth();
        setTsStatus({ type: "error", message: "Login timed out. Please try again." });
        return;
      }

      if (data.funnelNotEnabled && data.enableUrl) {
        await pollFunnelEnable(data.enableUrl);
        return;
      }

      setTsStatus({ type: "error", message: data.error || "Failed to connect" });
    } catch (error) {
      setTsStatus({ type: "error", message: error.message });
    } finally {
      setTsLoading(false);
      setTsConnecting(false);
      setTsProgress("");
      clearUserAuth();
    }
  };

  const pollFunnelEnable = async (enableUrl) => {
    requestUserAuth(enableUrl, "Open Funnel Settings");
    setTsProgress("Click \"Open Funnel Settings\" to enable Funnel...");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
        const data = await res.json();
        if (res.ok && data.success) {
          clearUserAuth();
          setTsUrl(data.tunnelUrl || "");
          const ok3 = await pingTsHealth(data.tunnelUrl);
          setTsEnabled(true);
          setTsStatus(ok3 ? null : { type: "warning", message: "Connected but not reachable yet." });
          return;
        }
        if (data.funnelNotEnabled) continue;
        if (data.error) {
          clearUserAuth();
          setTsStatus({ type: "error", message: data.error });
          return;
        }
      } catch { /* retry */ }
    }
    clearUserAuth();
    setTsStatus({ type: "error", message: "Timed out waiting for Funnel to be enabled." });
  };

  const handleDisableTailscale = async () => {
    setTsLoading(true);
    setTsStatus(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTsEnabled(false);
        setTsUrl("");
        setShowDisableTsModal(false);
        setTsStatus({ type: "success", message: "Tailscale disabled" });
      } else {
        setTsStatus({ type: "error", message: data.error || "Failed to disable Tailscale" });
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsLoading(false);
    }
  };

  const handleOpenTsModal = async () => {
    setTsStatus(null);
    setTsInstallLog([]);
    const data = await checkTailscaleInstalled();
    if (data?.installed && data?.hasCachedPassword) {
      handleConnectTailscale();
    } else {
      setShowTsModal(true);
    }
  };

  const closeAddModal = () => {
    setShowAddModal(false);
    setNewKeyName("");
    setNewKeyLimits(limitFormFromKey(null));
    setCreateError("");
  };

  const handleCreateKey = async () => {
    if (savingKey || !newKeyName.trim()) return;
    const invalid = limitFormError(newKeyLimits);
    if (invalid) return setCreateError(invalid);

    const payload = { name: newKeyName.trim(), ...limitPayloadFromForm(newKeyLimits) };
    setSavingKey(true);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        const optimisticKey = {
          id: data.id,
          key: data.key,
          name: data.name,
          machineId: data.machineId,
          isActive: true,
          note: "",
          access: { restricted: false, allow: [] },
          limit: payload.limit ?? null,
          expiresAt: payload.expiresAt ?? null,
          limitStatus: null,
          createdAt: new Date().toISOString(),
        };
        setKeys((prev) => {
          const next = [...prev, optimisticKey];
          setCached("/api/keys", { keys: next });
          return next;
        });
        closeAddModal();
        setCreatedKey(data.key);
        // Background sync so server ordering and limitStatus hydrate without blocking UI
        fetchData();
      } else {
        setCreateError(data.error || "Failed to create key");
      }
    } catch (error) {
      console.log("Error creating key:", error);
      setCreateError("Failed to create key");
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteKey = async (id) => {
    setConfirmState({
      title: "Delete API Key",
      message: "Delete this API key?",
      onConfirm: async () => {
        setConfirmState(null);
        const prevKeysSnapshot = keys;
        const nextKeys = prevKeysSnapshot.filter((k) => k.id !== id);
        setKeys(nextKeys);
        setCached("/api/keys", { keys: nextKeys });
        setVisibleKeys(prev => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        try {
          const res = await fetch(`/api/keys/${id}`, { method: "DELETE" });
          if (!res.ok) {
            throw new Error("Failed to delete key");
          }
        } catch (error) {
          console.log("Error deleting key:", error);
          setKeys(prevKeysSnapshot);
          setCached("/api/keys", { keys: prevKeysSnapshot });
          notify.error("Failed to delete API key");
        }
      }
    });
  };

  const handleToggleKey = async (id, isActive) => {
    const prevKeysSnapshot = keys;
    const nextKeys = prevKeysSnapshot.map((k) => (k.id === id ? { ...k, isActive } : k));
    setKeys(nextKeys);
    setCached("/api/keys", { keys: nextKeys });
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (!res.ok) throw new Error("Failed to toggle key");
    } catch (error) {
      console.log("Error toggling key:", error);
      setKeys(prevKeysSnapshot);
      setCached("/api/keys", { keys: prevKeysSnapshot });
      notify.error("Failed to update key state");
    }
  };

  const handleEditKey = (key) => {
    setEditKey(key);
    setEditName(key.name || "");
    setEditNote(key.note || "");
    setEditLimits(limitFormFromKey(key));
    setEditAccess(key.access || KEY_ACCESS_UNRESTRICTED);
    setEditError("");
  };

  // Save metadata, limits and any access changes in the same request.
  const handleSaveKeyEdit = async () => {
    if (savingKey || !editKey || !editName.trim()) return;
    const invalid = limitFormError(editLimits);
    if (invalid) return setEditError(invalid);
    const targetKey = editKey;
    const patch = keyEditPatch(targetKey, {
      name: editName,
      note: editNote,
      access: editAccess,
      ...limitPayloadFromForm(editLimits),
    });
    if (!Object.keys(patch).length) return setEditKey(null);

    const prevKeysSnapshot = keys;
    const optimisticKeys = prevKeysSnapshot.map((k) =>
      k.id === targetKey.id ? { ...k, ...patch } : k
    );
    setKeys(optimisticKeys);
    setCached("/api/keys", { keys: optimisticKeys });
    setSavingKey(true);
    try {
      const res = await fetch(`/api/keys/${targetKey.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.key) {
        // Keep the saved value even if the meter refresh fails. The PUT
        // response does not contain usage for a changed period.
        const limitsChanged = "limit" in patch || "expiresAt" in patch;
        setKeys((prev) => {
          const synced = prev.map((k) =>
            k.id === targetKey.id
              ? { ...k, ...data.key, limitStatus: limitsChanged ? null : k.limitStatus }
              : k
          );
          setCached("/api/keys", { keys: synced });
          return synced;
        });
        setEditKey(null);
        setEditError("");
        if (limitsChanged) fetchData();
      } else {
        throw new Error(data.error || "Failed to save key");
      }
    } catch (error) {
      console.log("Error updating key:", error);
      setKeys(prevKeysSnapshot);
      setCached("/api/keys", { keys: prevKeysSnapshot });
      setEditError(error?.message || "Failed to save key");
    } finally {
      setSavingKey(false);
    }
  };

  const maskKey = (fullKey) => {
    if (!fullKey || fullKey.length <= 10) return fullKey || "";
    return fullKey.slice(0, 6) + "•".repeat(fullKey.length - 10) + fullKey.slice(-4);
  };

  const toggleKeyVisibility = (keyId) => {
    setVisibleKeys(prev => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const baseUrl = useSyncExternalStore(emptySubscribe, getBaseUrlSnapshot, () => "/v1");

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const currentEndpoint = baseUrl;

  return (
    <div className="flex flex-col gap-8">
      {/* Endpoint Card */}
      <Card className="lg-pane">
        <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">api</span>
          API Endpoint
        </h2>

        {/* Endpoint rows */}
        <div className="flex flex-col gap-2.5">
          {/* Local */}
          <EndpointRow
            label="Local"
            url={currentEndpoint}
            copyId="local_url"
            copied={copied}
            onCopy={copy}
          />
          {/* Cloudflare Tunnel */}
          <div className="flex items-center gap-2">
            <span className={`flex h-9 shrink-0 items-center text-xs font-mono min-w-[88px] ${
              tunnelEnabled ? "text-primary" : "text-text-muted"
            }`}>Tunnel</span>
            {tunnelEnabled && !tunnelLoading && (tunnelPublicUrl || tunnelUrl) ? (
              <>
                <Input value={`${tunnelPublicUrl || tunnelUrl}/v1`} readOnly aria-label="Tunnel endpoint URL" className="flex-1 font-mono text-sm" inputClassName="h-9 py-0" />
                {!tunnelReachable ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-300/60 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:border-amber-700/60 dark:text-amber-400"
                    title={isTryCloudflareUrl(tunnelPublicUrl || tunnelUrl) ? "Waiting for Cloudflare DNS propagation" : "Connecting tunnel"}
                  >
                    <span className="material-symbols-outlined animate-spin text-[12px]">progress_activity</span>
                    {tunnelEverReachable
                      ? "Reconnecting"
                      : (isTryCloudflareUrl(tunnelPublicUrl || tunnelUrl) ? "DNS warming up" : "Connecting")}
                  </span>
                ) : null}
                <button
                  type="button"
                  aria-label="Copy tunnel URL"
                  onClick={() => copy(`${tunnelPublicUrl || tunnelUrl}/v1`, "tunnel_url")}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "tunnel_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tunnel" aria-label="Disable tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelEnabled && !tunnelLoading ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-amber-300 bg-amber-500/5 px-3 text-sm text-amber-600 dark:border-amber-800 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelEverReachable ? "Tunnel reconnecting..." : "Tunnel checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tunnel" aria-label="Disable tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelLoading ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelProgress || "Creating tunnel..."}
                </div>
                <button
                  onClick={() => { setTunnelLoading(false); setTunnelProgress(""); }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelStatus?.type === "error" ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-red-300 bg-red-500/5 px-3 text-sm text-red-600 dark:border-red-800 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tunnelStatus.message}
                </div>
                <Button size="md" variant="primary" icon="cloud_upload" className="lg-btn-compact" onClick={() => { setTunnelModalError(""); setShowEnableTunnelModal(true); }}>Enable</Button>
              </>
            ) : tunnelChecking ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  Checking...
                </div>
                <button
                  onClick={() => setTunnelChecking(false)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (
              <Button
                size="md"
                variant="primary"
                icon="cloud_upload"
                className="lg-btn-compact"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTunnelStatus({ type: "error", message: `Security required: ${unsafeReason}` });
                    return;
                  }
                  if (!requireApiKey) {
                    setTunnelStatus({ type: "error", message: "Security required: Enable \"Require API key\" before activating the tunnel." });
                    return;
                  }
                  setTunnelModalError("");
                  setShowEnableTunnelModal(true);
                }}
              >
                Enable
              </Button>
            )}
          </div>
          {/* Tailscale */}
          <div className="flex items-center gap-2">
            <span className={`flex h-9 shrink-0 items-center text-xs font-mono min-w-[88px] ${
              tsEnabled ? "text-primary" : "text-text-muted"
            }`}>Tailscale</span>
            {tsEnabled && !tsLoading && tsReachable ? (
              <>
                <Input value={`${tsUrl}/v1`} readOnly aria-label="Tailscale endpoint URL" className="flex-1 font-mono text-sm" inputClassName="h-9 py-0" />
                <button
                  type="button"
                  aria-label="Copy Tailscale URL"
                  onClick={() => copy(`${tsUrl}/v1`, "ts_url")}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "ts_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tailscale" aria-label="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsEnabled && !tsLoading && !tsReachable ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-amber-300 bg-amber-500/5 px-3 text-sm text-amber-600 dark:border-amber-800 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsEverReachable ? "Tailscale reconnecting..." : "Tailscale checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tailscale" aria-label="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (tsLoading || tsConnecting) ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsProgress || "Connecting..."}
                </div>
                {tsAuthUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="open_in_new"
                    onClick={() => window.open(tsAuthUrl, "tailscale_auth", "width=600,height=700,noopener,noreferrer")}
                  >
                    {tsAuthLabel || "Open"}
                  </Button>
                )}
                <button
                  onClick={() => { setTsLoading(false); setTsConnecting(false); setTsProgress(""); clearUserAuth(); }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsStatus?.type === "error" ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-red-300 bg-red-500/5 px-3 text-sm text-red-600 dark:border-red-800 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tsStatus.message}
                </div>
                <Button size="md" variant="primary" icon="vpn_lock" className="lg-btn-compact" onClick={handleOpenTsModal}>Enable</Button>
              </>
            ) : (
              <Button
                size="md"
                variant="primary"
                icon="vpn_lock"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTsStatus({ type: "error", message: `Security required: ${unsafeReason}` });
                    return;
                  }
                  handleOpenTsModal();
                }}
                className="lg-btn-compact bg-linear-to-r from-indigo-500 to-purple-500 hover:from-indigo-600 hover:to-purple-600 text-white!"
              >
                Enable
              </Button>
            )}
          </div>
        </div>

        {/* Pre-enable security gate banner */}
        {isLoginUnsafe && !tunnelEnabled && !tsEnabled && (
          <div className="mt-4">
            <SecurityWarning
              message={unsafeReason}
              action={{ label: "Open settings", href: "/dashboard/profile" }}
            />
          </div>
        )}

        {/* Security warnings when tunnel or tailscale is active */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 flex flex-col gap-2">
            {!requireApiKey && (
              <SecurityWarning
                message="Require API key is disabled — your endpoint is publicly accessible without authentication."
                action={{ label: "Enable", href: "#require-api-key" }}
              />
            )}
            {(!requireLogin || !hasPassword) && (
              <SecurityWarning
                message={
                  !requireLogin
                    ? "Require login is disabled — anyone can access your dashboard via tunnel."
                    : "Dashboard uses the default password — change it in Profile settings."
                }
                action={{
                  label: !requireLogin ? "Enable" : "Change password",
                  href: "/dashboard/profile",
                }}
              />
            )}
          </div>
        )}

        {/* Tunnel dashboard access option */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 pt-4 border-t border-border flex items-center gap-3">
            <Toggle
              checked={tunnelDashboardAccess}
              onChange={() => handleTunnelDashboardAccess(!tunnelDashboardAccess)}
            />
            <div className="flex items-center gap-1.5">
              <p className="font-medium text-sm">Allow dashboard access via tunnel</p>
              <Tooltip text="When enabled, the dashboard can be accessed through your tunnel or Tailscale URL (login still required). When disabled, dashboard access via tunnel/Tailscale is completely blocked." />
            </div>
          </div>
        )}
      </Card>

      {/* API Keys */}
      <Card id="require-api-key" className="lg-pane">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">vpn_key</span>
            API Keys
          </h2>
          {keys.length > 0 && (
            <Button icon="add" onClick={() => setShowAddModal(true)}>
              Create Key
            </Button>
          )}
        </div>

        <div className="flex items-center justify-between pb-4 mb-4 border-b border-border">
          <div>
            <p className="font-medium">Require API key</p>
            <p className="text-sm text-text-muted">
              Requests without a valid key will be rejected
            </p>
          </div>
          <Toggle
            checked={requireApiKey}
            onChange={() => handleRequireApiKey(!requireApiKey)}
          />
        </div>

        {isRemoteHost && !requireApiKey && (
          <div className="mb-4 -mt-2">
            <SecurityWarning message="Endpoint is exposed without an API key." />
          </div>
        )}

        {keys.length === 0 ? (
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">vpn_key</span>
            </div>
            <p className="text-text-main font-medium mb-1">No API keys yet</p>
            <p className="text-sm text-text-muted mb-4">Create your first API key to get started</p>
            <Button icon="add" onClick={() => setShowAddModal(true)}>
              Create Key
            </Button>
          </div>
        ) : (
          <div className="flex flex-col">
            {keys.map((key) => (
              <div
                key={key.id}
                className={`group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 py-3.5 border-b border-black/[0.03] dark:border-white/[0.03] last:border-b-0 ${key.isActive === false ? "opacity-60" : ""}`}
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-sm font-medium">{key.name}</p>
                    {key.isActive === false && (
                      <span className="rounded-full bg-orange-500/10 px-2 py-0.5 text-[10px] font-medium text-orange-600 dark:text-orange-400">Paused</span>
                    )}
                    <KeyLimitBadge status={key.limitStatus} />
                  </div>
                  <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
                    <code className="min-w-0 break-all font-mono text-xs text-text-muted">
                      {visibleKeys.has(key.id) ? key.key : maskKey(key.key)}
                    </code>
                    <div className="flex shrink-0 items-center">
                      <button
                        type="button"
                        aria-label={visibleKeys.has(key.id) ? "Hide key" : "Show key"}
                        onClick={() => toggleKeyVisibility(key.id)}
                        className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                        title={visibleKeys.has(key.id) ? "Hide key" : "Show key"}
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {visibleKeys.has(key.id) ? "visibility_off" : "visibility"}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="Copy API key"
                        onClick={() => copy(key.key, key.id)}
                        className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {copied === key.id ? "check" : "content_copy"}
                        </span>
                      </button>
                    </div>
                  </div>
                  {key.note && (
                    <p className="mt-1.5 truncate text-xs text-text-muted" title={key.note}>{key.note}</p>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Edit API key ${key.name}`}
                    onClick={() => handleEditKey(key)}
                    title="Edit key"
                    className="flex size-8 items-center justify-center rounded-full text-text-muted opacity-100 transition-all hover:bg-black/5 hover:text-primary sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 dark:hover:bg-white/5"
                  >
                    <span className="material-symbols-outlined text-[18px]">edit</span>
                  </button>
                  <Toggle
                    size="sm"
                    checked={key.isActive ?? true}
                    onChange={(checked) => {
                      if (key.isActive && !checked) {
                        setConfirmState({
                          title: "Pause API Key",
                          message: `Pause API key "${key.name}"?\n\nThis key will stop working immediately but can be resumed later.`,
                          onConfirm: async () => {
                            setConfirmState(null);
                            handleToggleKey(key.id, checked);
                          }
                        });
                      } else {
                        handleToggleKey(key.id, checked);
                      }
                    }}
                    title={key.isActive ? "Pause key" : "Resume key"}
                  />
                  <button
                    type="button"
                    aria-label={`Delete API key ${key.name}`}
                    onClick={() => handleDeleteKey(key.id)}
                    className="flex size-8 items-center justify-center rounded-full text-red-500 opacity-100 transition-all hover:bg-red-500/10 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                  >
                    <span className="material-symbols-outlined text-[18px]">delete</span>
                  </button>
                </div>
                <div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  <span className="text-xs text-text-muted">
                    Created {new Date(key.createdAt).toLocaleDateString()}
                  </span>
                  <KeyAccessSummary access={key.access} onEdit={() => handleEditKey(key)} />
                  <KeyLimitMeter status={key.limitStatus} />
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Add Key Modal */}
      <Modal
        isOpen={showAddModal}
        title="Create API Key"
        size="xl"
        className={styles.editor}
        onClose={() => !savingKey && closeAddModal()}
        footer={
          <>
            <Button onClick={closeAddModal} variant="ghost" disabled={savingKey}>Cancel</Button>
            <Button onClick={handleCreateKey} loading={savingKey} disabled={!newKeyName.trim()}>Create</Button>
          </>
        }
      >
        <fieldset disabled={savingKey} className={styles.content}>
          <Input
            label="Key Name"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="Production Key"
          />
          <KeyLimitFields idPrefix="new-key" value={newKeyLimits} onChange={(v) => { setNewKeyLimits(v); setCreateError(""); }} />
          <p className="text-xs text-text-muted">
            New keys allow all models. To limit access, edit the key before sharing it.
          </p>
          {createError && <p role="alert" className="text-sm text-danger">{createError}</p>}
        </fieldset>
      </Modal>

      {/* Edit Key Modal */}
      <Modal
        isOpen={!!editKey}
        title="Edit API Key"
        size="xl"
        className={styles.editor}
        inert={pickerOpen}
        onClose={() => !savingKey && setEditKey(null)}
        footer={
          <div className="flex w-full flex-col gap-2">
            {editError && <p role="alert" className="text-sm text-danger">{editError}</p>}
            <div className="flex justify-end gap-2">
              <Button onClick={() => setEditKey(null)} variant="ghost" disabled={savingKey}>Cancel</Button>
              <Button onClick={handleSaveKeyEdit} loading={savingKey} disabled={!editName.trim()}>Save</Button>
            </div>
          </div>
        }
      >
        <fieldset disabled={savingKey} className={styles.content}>
          <Input
            label="Key Name"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            placeholder="Production Key"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            required
          />
          <KeyLimitFields idPrefix="edit-key" value={editLimits} onChange={(v) => { setEditLimits(v); setEditError(""); }} />
          <KeyAccessControls
            access={editAccess}
            onChange={(access) => { setEditAccess(access); setEditError(""); }}
            pickerOpen={pickerOpen}
            setPickerOpen={setPickerOpen}
          />
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="key-note" className="text-sm font-medium text-text-main">Note</label>
              <span className="text-xs text-text-muted">{editNote.length}/{API_KEY_NOTE_MAX_LENGTH}</span>
            </div>
            <textarea
              id="key-note"
              rows={2}
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
              placeholder="What is this key used for?"
              maxLength={API_KEY_NOTE_MAX_LENGTH}
              className="w-full resize-y rounded-[14px] lg-inset px-3.5 py-2.5 text-base text-text-main placeholder-text-muted/70 sm:text-sm"
            />
          </div>
        </fieldset>
      </Modal>

      {/* Created Key Modal */}
      <Modal
        isOpen={!!createdKey}
        title="API Key Created"
        onClose={() => setCreatedKey(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <p className="text-sm text-yellow-800 dark:text-yellow-200 mb-2 font-medium">
              Save this key now!
            </p>
            <p className="text-sm text-yellow-600 dark:text-yellow-300">
              Store this key securely. You can view or copy it later from the API Keys list.
            </p>
          </div>
          <div className="flex gap-2">
            <Input
              value={createdKey || ""}
              readOnly
              className="flex-1 font-mono text-sm"
            />
            <Button
              variant="secondary"
              icon={copied === "created_key" ? "check" : "content_copy"}
              onClick={() => copy(createdKey, "created_key")}
            >
              {copied === "created_key" ? "Copied!" : "Copy"}
            </Button>
          </div>
          <Button onClick={() => setCreatedKey(null)} fullWidth>
            Done
          </Button>
        </div>
      </Modal>

      {/* Enable Tunnel Modal */}
      <Modal
        isOpen={showEnableTunnelModal}
        title="Enable Tunnel"
        onClose={() => {
          setShowEnableTunnelModal(false);
          setTunnelTokenInput("");
          setShowTunnelToken(false);
          setCfApiKeyInput("");
          setShowCfApiKey(false);
          setTunnelModalError("");
        }}
      >
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-3 gap-1.5 p-1 rounded-lg bg-surface-2 border border-border-subtle">
            <button
              type="button"
              onClick={() => { setTunnelSetupTab("auto"); setTunnelModalError(""); }}
              className={`rounded-md px-2.5 py-2 text-xs font-medium transition-colors text-left ${
                tunnelSetupTab === "auto"
                  ? "bg-primary text-white shadow-sm"
                  : "text-text-muted hover:text-text-main"
              }`}
            >
              <div className="font-semibold">Auto (API Key)</div>
              <div className={`text-[10px] ${tunnelSetupTab === "auto" ? "text-white/80" : "text-text-muted"}`}>
                1-click, shortest domain
              </div>
            </button>
            <button
              type="button"
              onClick={() => { setTunnelSetupTab("named"); setTunnelMode("named"); setTunnelModalError(""); }}
              className={`rounded-md px-2.5 py-2 text-xs font-medium transition-colors text-left ${
                tunnelSetupTab === "named"
                  ? "bg-primary text-white shadow-sm"
                  : "text-text-muted hover:text-text-main"
              }`}
            >
              <div className="font-semibold">Manual Token</div>
              <div className={`text-[10px] ${tunnelSetupTab === "named" ? "text-white/80" : "text-text-muted"}`}>
                Custom URL + Token
              </div>
            </button>
            <button
              type="button"
              onClick={() => { setTunnelSetupTab("quick"); setTunnelMode("quick"); setTunnelModalError(""); }}
              className={`rounded-md px-2.5 py-2 text-xs font-medium transition-colors text-left ${
                tunnelSetupTab === "quick"
                  ? "bg-primary text-white shadow-sm"
                  : "text-text-muted hover:text-text-main"
              }`}
            >
              <div className="font-semibold">Quick Tunnel</div>
              <div className={`text-[10px] ${tunnelSetupTab === "quick" ? "text-white/80" : "text-text-muted"}`}>
                Free random URL
              </div>
            </button>
          </div>

          {tunnelSetupTab === "auto" ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-text-main" htmlFor="cf-email-input">
                  Cloudflare Email <span className="text-text-muted font-normal">(for Global API Key)</span>
                </label>
                <Input
                  id="cf-email-input"
                  type="email"
                  value={cfEmail}
                  onChange={(e) => { setCfEmail(e.target.value); setTunnelModalError(""); }}
                  placeholder="you@example.com (leave empty if using API Token)"
                  className="text-sm"
                />
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-text-main" htmlFor="cf-apikey-input">
                    Cloudflare Global API Key
                  </label>
                  {cfApiKeyConfigured ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      Saved
                    </span>
                  ) : null}
                </div>
                <div className="relative flex items-center">
                  <Input
                    id="cf-apikey-input"
                    type={showCfApiKey ? "text" : "password"}
                    value={cfApiKeyInput}
                    onChange={(e) => { setCfApiKeyInput(e.target.value); setTunnelModalError(""); }}
                    placeholder={cfApiKeyConfigured ? "Key saved — leave blank to reuse or paste new key" : "Paste Cloudflare Global API Key"}
                    className="w-full font-mono text-xs pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCfApiKey((prev) => !prev)}
                    className="absolute right-2 text-text-muted hover:text-text-main"
                    aria-label={showCfApiKey ? "Hide key" : "Show key"}
                  >
                    <span className="material-symbols-outlined text-[18px]">
                      {showCfApiKey ? "visibility_off" : "visibility"}
                    </span>
                  </button>
                </div>
                <p className="text-[11px] text-text-muted">
                  Stored locally only — excluded from DB backup export.
                </p>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-text-main" htmlFor="cf-zone-select">
                  Domain
                </label>
                <div className="flex gap-2">
                  <select
                    id="cf-zone-select"
                    value={cfSelectedZoneId}
                    onChange={(e) => { setCfSelectedZoneId(e.target.value); setTunnelModalError(""); }}
                    className="flex-1 h-9 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-main outline-none focus:border-primary"
                  >
                    <option value="auto">
                      {cfRecommendedZoneId
                        ? `Auto (random shortest — e.g. ${cfZones.find((z) => z.id === cfRecommendedZoneId)?.name || ""})`
                        : "Auto (random shortest domain)"}
                    </option>
                    {cfZones.map((z) => (
                      <option key={z.id} value={z.id}>
                        {z.name}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleScanCloudflareZones}
                    disabled={cfScanningZones}
                  >
                    {cfScanningZones ? "Scanning..." : "Scan Domains"}
                  </Button>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-text-main" htmlFor="cf-subdomain-input">
                  Subdomain <span className="text-text-muted font-normal">(optional)</span>
                </label>
                <Input
                  id="cf-subdomain-input"
                  value={cfSubdomainInput}
                  onChange={(e) => { setCfSubdomainInput(e.target.value); setTunnelModalError(""); }}
                  placeholder="Auto (e.g. 9r-k4m9) or type custom like 'api'"
                  className="font-mono text-sm"
                />
                <p className="text-[11px] text-text-muted">
                  Automatically creates tunnel, maps <span className="font-mono">http://127.0.0.1:20128</span>, sets proxied DNS CNAME, and connects.
                </p>
              </div>
            </div>
          ) : tunnelSetupTab === "named" ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-text-main" htmlFor="tunnel-custom-domain">
                  Custom Domain
                </label>
                <Input
                  id="tunnel-custom-domain"
                  value={tunnelCustomDomain}
                  onChange={(e) => { setTunnelCustomDomain(e.target.value); setTunnelModalError(""); }}
                  placeholder="https://api.yourdomain.com"
                  className="font-mono text-sm"
                />
                <p className="text-[11px] text-text-muted">
                  Route this hostname to <span className="font-mono">http://127.0.0.1:20128</span> in Cloudflare Zero Trust. <span className="font-mono">/v1</span> is added automatically.
                </p>
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-text-main" htmlFor="tunnel-token-input">
                    Cloudflare Tunnel Token
                  </label>
                  {tunnelTokenConfigured ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      Saved
                    </span>
                  ) : null}
                </div>
                <div className="relative flex items-center">
                  <Input
                    id="tunnel-token-input"
                    type={showTunnelToken ? "text" : "password"}
                    value={tunnelTokenInput}
                    onChange={(e) => { setTunnelTokenInput(e.target.value); setTunnelModalError(""); }}
                    placeholder={tunnelTokenConfigured ? "Token saved — leave blank to reuse or paste new token" : "eyJ... or cloudflared service install eyJ..."}
                    className="w-full font-mono text-xs pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowTunnelToken((prev) => !prev)}
                    className="absolute right-2 text-text-muted hover:text-text-main"
                    aria-label={showTunnelToken ? "Hide token" : "Show token"}
                  >
                    <span className="material-symbols-outlined text-[18px]">
                      {showTunnelToken ? "visibility_off" : "visibility"}
                    </span>
                  </button>
                </div>
              </div>

              <div className="rounded-lg bg-surface-2 border border-border-subtle p-3 text-xs text-text-muted space-y-1">
                <p className="font-medium text-text-main">Quick Setup (Cloudflare Zero Trust — Free):</p>
                <p>1. Zero Trust → Networks → Tunnels → Create a tunnel (Cloudflared).</p>
                <p>2. Public Hostname: pick your domain and set Service to <span className="font-mono">HTTP → 127.0.0.1:20128</span>.</p>
                <p>3. Copy the tunnel token (or full install command) and paste above.</p>
              </div>
            </div>
          ) : (
            <>
              <div className="bg-surface-2 border border-border-subtle rounded-lg p-4">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-primary">cloud_upload</span>
                  <div>
                    <p className="text-sm text-text-main font-medium mb-1">
                      Cloudflare Quick Tunnel
                    </p>
                    <p className="text-sm text-text-muted">
                      Expose your local 9Router without an account using a temporary <span className="font-mono">*.trycloudflare.com</span> URL.
                    </p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                {TUNNEL_BENEFITS.map((benefit) => (
                  <div key={benefit.title} className="flex flex-col items-center text-center p-3 rounded-lg bg-sidebar/50">
                    <span className="material-symbols-outlined text-xl text-primary mb-1">{benefit.icon}</span>
                    <p className="text-xs font-semibold">{benefit.title}</p>
                    <p className="text-xs text-text-muted">{benefit.desc}</p>
                  </div>
                ))}
              </div>

              <p className="text-xs text-text-muted">
                Requires outbound port 7844 (TCP/UDP). Quick Tunnel DNS propagation depends on Cloudflare&apos;s free zone and resets URL on restart.
              </p>
            </>
          )}

          {tunnelModalError ? (
            <div className="rounded-lg border border-red-300 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:border-red-800 dark:text-red-400">
              {tunnelModalError}
            </div>
          ) : null}

          <div className="flex gap-2">
            <Button
              onClick={() => {
                if (tunnelSetupTab === "auto") return handleAutoSetupTunnel();
                return handleEnableTunnel(tunnelSetupTab);
              }}
              fullWidth
            >
              {tunnelSetupTab === "auto"
                ? "Auto Setup & Connect"
                : (tunnelSetupTab === "named" ? "Connect Tunnel" : "Start Tunnel")}
            </Button>
            <Button
              onClick={() => {
                setShowEnableTunnelModal(false);
                setTunnelTokenInput("");
                setShowTunnelToken(false);
                setCfApiKeyInput("");
                setShowCfApiKey(false);
                setTunnelModalError("");
              }}
              variant="ghost"
              fullWidth
            >
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      {/* Disable Cloudflare Tunnel Modal */}
      <Modal
        isOpen={showDisableTunnelModal}
        title="Disable Tunnel" aria-label="Disable tunnel"
        onClose={() => !tunnelLoading && setShowDisableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">The Cloudflare tunnel will be disconnected. Remote access via tunnel URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTunnel} fullWidth disabled={tunnelLoading} variant="danger">
              {tunnelLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTunnelModal(false)} variant="ghost" fullWidth disabled={tunnelLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Tailscale Modal */}
      <Modal
        isOpen={showTsModal}
        title="Tailscale Funnel"
        onClose={() => { if (!tsInstalling) { setShowTsModal(false); setTsSudoPassword(""); setTsStatus(null); } }}
      >
        <div className="flex flex-col gap-4">
          {/* Checking state */}
          {tsInstalled === null && (
            <p className="text-sm text-text-muted flex items-center gap-2">
              <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
              Checking...
            </p>
          )}

          {/* Not installed */}
          {tsInstalled === false && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-text-muted">Tailscale is not installed. Install it to enable Funnel.</p>
              <div className="flex gap-2">
                <Button onClick={handleInstallTailscale} fullWidth>
                  Install Tailscale
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {/* Installing with progress log */}
          {tsInstalling && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                Installing Tailscale...
              </div>
              {tsInstallLog.length > 0 && (
                <div ref={tsLogRef} className="bg-black/5 dark:bg-white/5 rounded p-2 max-h-40 overflow-y-auto font-mono text-xs text-text-muted">
                  {tsInstallLog.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Installed: show Connect button */}
          {tsInstalled === true && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                <span className="material-symbols-outlined text-[16px]">check_circle</span>
                Tailscale installed
              </div>
              <div className="flex gap-2">
                <Button
                  onClick={() => handleConnectTailscale()}
                  fullWidth
                >
                  Connect
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {tsStatus && <StatusAlert status={tsStatus} />}
        </div>
      </Modal>

      {/* Disable Tailscale Modal */}
      <Modal
        isOpen={showDisableTsModal}
        title="Disable Tailscale" aria-label="Disable Tailscale"
        onClose={() => !tsLoading && setShowDisableTsModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">Tailscale Funnel will be stopped. Remote access via Tailscale URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTailscale} fullWidth disabled={tsLoading} variant="danger">
              {tsLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTsModal(false)} variant="ghost" fullWidth disabled={tsLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />
    </div>
  );
}


APIPageClient.propTypes = {
  machineId: PropTypes.string.isRequired,
};
