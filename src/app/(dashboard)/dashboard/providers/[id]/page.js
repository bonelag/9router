"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";
import { Card, Button, Badge, Input, Modal, CardSkeleton, OAuthModal, KiroOAuthWrapper, CursorAuthModal, ZedAuthModal, XiaomiMimoAuthModal, IFlowCookieModal, GitLabAuthModal, Toggle, Select, EditConnectionModal, ConnectionJsonModal, NoAuthProxyCard, ConfirmModal } from "@/shared/components";
import { OAUTH_PROVIDERS, APIKEY_PROVIDERS, FREE_PROVIDERS, FREE_TIER_PROVIDERS, WEB_COOKIE_PROVIDERS, getProviderAlias, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomProviderId, AI_PROVIDERS } from "@/shared/constants/providers";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { translate } from "@/i18n/runtime";
import useSettingsStore from "@/store/settingsStore";
import { useNotificationStore } from "@/store/notificationStore";
import { getCached, setCached, fetchJsonCached } from "@/shared/utils/clientCache";
import { mergeCatalogModels, supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { fetchSuggestedModels } from "@/shared/utils/providerModelsFetcher";
import { applyQoderModelNames, getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";
import ModelRow from "./ModelRow";
import PassthroughModelsSection from "./PassthroughModelsSection";
import CompatibleModelsSection from "./CompatibleModelsSection";
import ConnectionRow from "./ConnectionRow";
import AddApiKeyModal from "./AddApiKeyModal";
import EditCompatibleNodeModal from "./EditCompatibleNodeModal";
import AddCustomModelModal from "./AddCustomModelModal";
import EditModelModal from "./EditModelModal";
import BulkImportCodexModal from "./BulkImportCodexModal";
import BulkImportGrokCliModal from "./BulkImportGrokCliModal";
import CustomConfigCard from "./CustomConfigCard";
import AutoPingScheduleModal from "./AutoPingScheduleModal";
import WebLoginButton, { WEB_LOGIN_PROVIDERS } from "../components/WebLoginButton.js";
import MinimaxLeaseButton from "../components/MinimaxLeaseButton.js";
import { getScheduleSlotLabels } from "@/shared/services/quotaPingSchedule";

const ONE_BY_ONE_DELAY_MS = 1000;

const MCODE_LEASE_PROVIDERS = new Set(["minimax-code", "minimax-code-global"]);

const AUTO_PING_SETTINGS_KEYS = {
  claude: "claudeAutoPing",
  codex: "codexAutoPing",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const RECONNECT_UNSUPPORTED_PROVIDERS = new Set(["kiro", "cursor", "zed", "gitlab", "codex", "xai", "trae", "windsurf", "xiaomi-mimo"]);

export default function ProviderDetailPage() {
  const params = useParams();
  const router = useRouter();
  const notify = useNotificationStore();
  const providerId = params.id;
  const providerAlias = getProviderAlias(providerId);
  const isOpenAICompatible = isOpenAICompatibleProvider(providerId);
  const isAnthropicCompatible = isAnthropicCompatibleProvider(providerId);
  const isCompatible = isOpenAICompatible || isAnthropicCompatible;
  const providerStorageAlias = isCompatible ? providerId : providerAlias;

  const cachedProvidersData = getCached("/api/providers");
  const cachedNodesData = getCached("/api/provider-nodes");
  const cachedProxyPoolsData = getCached("/api/proxy-pools?isActive=true");
  const cachedAliasesData = getCached("/api/models/alias");
  const cachedCustomModelsData = getCached("/api/models/custom");
  const cachedDisabledData = getCached(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`);
  const cachedDeletedData = getCached(`/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`);
  const cachedOverridesData = getCached(`/api/models/overrides?providerId=${encodeURIComponent(providerId)}`);
  const cachedSettings = useSettingsStore.getState().settings;
  const hasWarmCache = isCompatible ? !!(cachedProvidersData && cachedNodesData) : !!cachedProvidersData;

  const { getCaps } = useModelCaps();
  const [connections, setConnections] = useState(() =>
    (cachedProvidersData?.connections || []).filter((c) => c.provider === providerId)
  );
  const [loading, setLoading] = useState(() => !hasWarmCache);
  const [providerNode, setProviderNode] = useState(() =>
    (cachedNodesData?.nodes || []).find((entry) => entry.id === providerId) || null
  );
  const [proxyPools, setProxyPools] = useState(() => cachedProxyPoolsData?.proxyPools || []);
  const [showOAuthModal, setShowOAuthModal] = useState(false);
  const [reconnectConnectionId, setReconnectConnectionId] = useState(null);
  const [showXiaomiMimoModal, setShowXiaomiMimoModal] = useState(false);
  const [showIFlowCookieModal, setShowIFlowCookieModal] = useState(false);
  const [showAddApiKeyModal, setShowAddApiKeyModal] = useState(false);
  const [addConnectionError, setAddConnectionError] = useState("");
  const [showBulkImportCodex, setShowBulkImportCodex] = useState(false);
  const [showBulkImportGrokCli, setShowBulkImportGrokCli] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [jsonModalConnection, setJsonModalConnection] = useState(null);
  const [isLocalhost, setIsLocalhost] = useState(() => cachedProvidersData?.isLocalhost === true);
  const [showEditNodeModal, setShowEditNodeModal] = useState(false);
  const [showBulkProxyModal, setShowBulkProxyModal] = useState(false);
  const [selectedConnection, setSelectedConnection] = useState(null);
  const [modelAliases, setModelAliases] = useState(() => cachedAliasesData?.aliases || {});
  const [customModels, setCustomModels] = useState(() => cachedCustomModelsData?.models || []);
  const [headerImgError, setHeaderImgError] = useState(false);
  const [modelTestResults, setModelTestResults] = useState({});
  const [modelsTestError, setModelsTestError] = useState("");
  const [testingModelIds, setTestingModelIds] = useState(() => new Set());
  const [showAddCustomModel, setShowAddCustomModel] = useState(false);
  const [selectedConnectionIds, setSelectedConnectionIds] = useState([]);
  const [bulkProxyPoolId, setBulkProxyPoolId] = useState("__none__");
  const [bulkUpdatingProxy] = useState(false);
  const [providerStrategy, setProviderStrategy] = useState(() =>
    ((cachedSettings?.providerStrategies || {})[providerId] || {}).fallbackStrategy || null
  );
  const [providerStickyLimit, setProviderStickyLimit] = useState(() => {
    const ov = (cachedSettings?.providerStrategies || {})[providerId] || {};
    return ov.stickyRoundRobinLimit != null ? String(ov.stickyRoundRobinLimit) : "1";
  });
  const [thinkingMode, setThinkingMode] = useState(() =>
    ((cachedSettings?.providerThinking || {})[providerId] || {}).mode || "auto"
  );
  const [providerTranslateEnabled, setProviderTranslateEnabled] = useState(() =>
    isCompatible && cachedSettings?.userMessageTranslation?.providerEnabled?.[providerId] === true
  );
  const [autoPing, setAutoPing] = useState(() => {
    const k = AUTO_PING_SETTINGS_KEYS[providerId];
    const cfg = (k && cachedSettings?.[k]) || {};
    return { enabled: cfg.enabled === true, connections: cfg.connections || {}, schedules: cfg.schedules || {} };
  });
  const [scheduleConnection, setScheduleConnection] = useState(null);
  const [suggestedModels, setSuggestedModels] = useState([]);
  const [liveModels, setLiveModels] = useState([]);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [lastModelSync, setLastModelSync] = useState(null);
  const catalogRequest = useRef(0);
  const [liveModelsError, setLiveModelsError] = useState(null);
  const [kiloFreeModels, setKiloFreeModels] = useState([]);
  const [disabledModelIds, setDisabledModelIds] = useState(() => cachedDisabledData?.ids || []);
  const [deletedModelIds, setDeletedModelIds] = useState(() => cachedDeletedData?.ids || []);
  const [modelOverrides, setModelOverrides] = useState(() => cachedOverridesData?.overrides || {});
  const [editingModel, setEditingModel] = useState(null);
  const [fetchingOfficialModels, setFetchingOfficialModels] = useState(false);
  const [confirmState, setConfirmState] = useState(null);
  const [showAgRiskModal, setShowAgRiskModal] = useState(false);
  const [oneByOneRunning, setOneByOneRunning] = useState(false);
  const [oneByOneStopping, setOneByOneStopping] = useState(false);
  const [oneByOneCurrentConnectionId, setOneByOneCurrentConnectionId] = useState(null);
  const [oneByOneResults, setOneByOneResults] = useState({});
  const [oneByOneSummary, setOneByOneSummary] = useState(null);
  const stopOneByOneRef = useRef(false);
  const [importingQoderModels, setImportingQoderModels] = useState(false);
  const [importingClineModels, setImportingClineModels] = useState(false);
  const { copied, copy } = useCopyToClipboard();

  const AG_RISK_STORAGE_KEY = "ag_risk_confirmed";

  const openOAuthConnection = () => {
    setShowOAuthModal(true);
  };

  const triggerOAuthConnection = () => {
    if (providerId === "antigravity" && typeof window !== "undefined") {
      const confirmed = window.localStorage.getItem(AG_RISK_STORAGE_KEY) === "true";
      if (!confirmed) {
        setShowAgRiskModal(true);
        return;
      }
    }
    // Xiaomi Desktop: auto-import local credentials first, OAuth as fallback
    if (providerId === "xiaomi-mimo") {
      setShowXiaomiMimoModal(true);
      return;
    }
    if (isOAuth) {
      openOAuthConnection();
      return;
    }
    setAddConnectionError("");
    setShowAddApiKeyModal(true);
  };

  const triggerApiKeyConnection = () => {
    setAddConnectionError("");
    setShowAddApiKeyModal(true);
  };

  const triggerAddConnection = () => {
    if (isOAuth) {
      triggerOAuthConnection();
      return;
    }
    triggerApiKeyConnection();
  };

  const handleAgRiskConfirm = () => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(AG_RISK_STORAGE_KEY, "true");
    }
    setShowAgRiskModal(false);
    if (isOAuth) {
      openOAuthConnection();
      return;
    }
    triggerApiKeyConnection();
  };

  const providerInfo = providerNode
    ? {
        id: providerNode.id,
        name: providerNode.name || (providerNode.type === "anthropic-compatible" ? "Anthropic Compatible" : "OpenAI Compatible"),
        color: providerNode.type === "anthropic-compatible" ? "#D97757" : "#10A37F",
        textIcon: providerNode.type === "anthropic-compatible" ? "AC" : "OC",
        apiType: providerNode.apiType,
        baseUrl: providerNode.baseUrl,
        type: providerNode.type,
      }
    : (OAUTH_PROVIDERS[providerId] || APIKEY_PROVIDERS[providerId] || FREE_PROVIDERS[providerId] || FREE_TIER_PROVIDERS[providerId] || WEB_COOKIE_PROVIDERS[providerId]);
  const authModes = providerInfo?.authModes || [];
  const isOAuth = !!OAUTH_PROVIDERS[providerId] || !!FREE_PROVIDERS[providerId] || authModes.includes("oauth");
  const supportsApiKeyAuth = !!APIKEY_PROVIDERS[providerId] || authModes.includes("apikey");
  // Reconnect reuses the generic OAuthModal → /exchange or /poll. Providers with their own
  // login modal or a server-side proxy that saves the connection itself are not wired yet.
  const supportsReconnect = isOAuth && !RECONNECT_UNSUPPORTED_PROVIDERS.has(providerId);
  const isFreeNoAuth = !!FREE_PROVIDERS[providerId]?.noAuth;
  const staticModels = getModelsByProviderId(providerId);
  const catalogConnection = connections.find((conn) => conn.provider === providerId && supportsLiveCatalog(conn));
  const catalogId = catalogConnection?.id;
  const catalogUpdatedAt = catalogConnection?.updatedAt;
  const models = applyQoderModelNames(
    catalogId && liveModels.length ? liveModels : staticModels, customModels, providerAlias
  );
  const hasDualAuthModes = !isCompatible && isOAuth && supportsApiKeyAuth;
  const oauthConnectionLabel =
    providerId === "xai" ? "Grok Build OAuth"
    : providerId === "grok-cli" ? "Grok CLI Device Login"
    : providerId === "kimi" ? "Kimi Coding OAuth"
    : (providerId === "opencode-go" || providerId === "opencode-zen") ? "OpenCode Console Sign-in"
    : providerId === "opendesign-go" ? "OpenDesign Sign-in"
    : "OAuth";
  const apiKeyConnectionLabel =
    providerId === "xai" ? "xAI API Key"
    : providerId === "kimi" ? "Kimi API Key"
    : (providerId === "qoder" || providerId === "qoder-cn") ? "PAT"
    : "API Key";
  // Resolve suffix "(level)" for a model when a thinking level is picked and the model supports it.
  const resolveThinkingSuffix = (modelId) => {
    if (!thinkingMode || thinkingMode === "auto") return null;
    const levels = getThinkingLevels(providerId, modelId);
    return levels && levels.includes(thinkingMode) ? thinkingMode : null;
  };
  // Union of levels across this provider's reasoning models — drives the level picker options.
  // Include custom models too (e.g. manually added gpt-5.6-sol → max).
  const providerThinkingLevels = (() => {
    const set = new Set();
    const seen = new Set();
    const addLevels = (modelId) => {
      if (!modelId || seen.has(modelId)) return;
      seen.add(modelId);
      const lv = getThinkingLevels(providerId, modelId);
      if (lv) lv.forEach((l) => { if (l !== "none") set.add(l); });
    };
    for (const m of models) addLevels(m.id);
    for (const m of kiloFreeModels) addLevels(m.id);
    for (const entry of customModels) {
      if (entry.providerAlias !== providerStorageAlias) continue;
      if ((entry.kind || entry.type || "llm") !== "llm") continue;
      addLevels(entry.id);
    }
    return set.size ? ["auto", ...[...set]] : null;
  })();
  const providerDisplayAlias = isCompatible
    ? (providerNode?.prefix || providerId)
    : providerAlias;

  const syncProvidersCache = useCallback((nextProviderConnections) => {
    setCached("/api/providers", (prevCache) => {
      if (!prevCache?.connections) return prevCache;
      const otherConnections = prevCache.connections.filter((c) => c.provider !== providerId);
      return {
        ...prevCache,
        connections: [...otherConnections, ...nextProviderConnections],
      };
    });
  }, [providerId]);

  const fetchDisabledModels = useCallback(async () => {
    try {
      const storageAlias =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId)
          ? providerId
          : getProviderAlias(providerId);
      const url = `/api/models/disabled?providerAlias=${encodeURIComponent(storageAlias)}`;
      const data = await fetchJsonCached(url, { force: true, fetchOptions: { cache: "no-store" } });
      if (data) setDisabledModelIds(data.ids || []);
    } catch (error) {
      console.log("Error fetching disabled models:", error);
    }
  }, [providerId]);

  const fetchDeletedModels = useCallback(async () => {
    try {
      const storageAlias =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId)
          ? providerId
          : getProviderAlias(providerId);
      const url = `/api/models/deleted?providerAlias=${encodeURIComponent(storageAlias)}`;
      const data = await fetchJsonCached(url, { force: true, fetchOptions: { cache: "no-store" } });
      if (data) setDeletedModelIds(data.ids || []);
    } catch (error) {
      console.log("Error fetching deleted models:", error);
    }
  }, [providerId]);

  const fetchModelOverrides = useCallback(async () => {
    try {
      const url = `/api/models/overrides?providerId=${encodeURIComponent(providerId)}`;
      const data = await fetchJsonCached(url, { force: true, fetchOptions: { cache: "no-store" } });
      if (data) setModelOverrides(data.overrides || {});
    } catch (error) {
      console.log("Error fetching model overrides:", error);
    }
  }, [providerId]);

  const handleSaveModelOverride = async (modelId, patch) => {
    const prevOverrides = modelOverrides;
    const optimisticEntry = { ...(prevOverrides[modelId] || {}), ...patch };
    for (const [k, v] of Object.entries(optimisticEntry)) {
      if (v === null || v === undefined || v === "" || v === false) {
        delete optimisticEntry[k];
      }
    }
    const nextOverrides = { ...prevOverrides };
    if (Object.keys(optimisticEntry).length === 0) delete nextOverrides[modelId];
    else nextOverrides[modelId] = optimisticEntry;

    setModelOverrides(nextOverrides);
    setCached(`/api/models/overrides?providerId=${encodeURIComponent(providerId)}`, { overrides: nextOverrides });

    try {
      const res = await fetch("/api/models/overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId, modelId, ...patch }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save model settings");
      if (Object.hasOwn(data, "override")) {
        const synced = { ...nextOverrides };
        if (data.override) synced[modelId] = data.override;
        else delete synced[modelId];
        setModelOverrides(synced);
        setCached(`/api/models/overrides?providerId=${encodeURIComponent(providerId)}`, { overrides: synced });
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("customModelChanged"));
      }
    } catch (err) {
      setModelOverrides(prevOverrides);
      setCached(`/api/models/overrides?providerId=${encodeURIComponent(providerId)}`, { overrides: prevOverrides });
      throw err;
    }
  };

  const handleDeleteOfficialModel = async (modelId) => {
    const prevIds = deletedModelIds;
    const nextIds = prevIds.includes(modelId) ? prevIds : [...prevIds, modelId];
    setDeletedModelIds(nextIds);
    const cacheKey = `/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    setCached(cacheKey, { ids: nextIds });
    try {
      const res = await fetch("/api/models/deleted", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: providerStorageAlias, ids: [modelId] }),
      });
      if (!res.ok) throw new Error("Failed to delete model");
    } catch (error) {
      console.log("Error deleting model:", error);
      setDeletedModelIds(prevIds);
      setCached(cacheKey, { ids: prevIds });
      notify.error("Failed to remove model");
    }
  };

  const handleDisableModel = async (modelId) => {
    const prevIds = disabledModelIds;
    const nextIds = prevIds.includes(modelId) ? prevIds : [...prevIds, modelId];
    setDisabledModelIds(nextIds);
    const cacheKey = `/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    setCached(cacheKey, { ids: nextIds });
    try {
      const res = await fetch("/api/models/disabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: providerStorageAlias, ids: [modelId] }),
      });
      if (!res.ok) throw new Error("Failed to disable model");
    } catch (error) {
      console.log("Error disabling model:", error);
      setDisabledModelIds(prevIds);
      setCached(cacheKey, { ids: prevIds });
      notify.error("Failed to disable model");
    }
  };

  const handleEnableModel = async (modelId) => {
    const prevIds = disabledModelIds;
    const nextIds = prevIds.filter((id) => id !== modelId && id !== "*");
    setDisabledModelIds(nextIds);
    const cacheKey = `/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    setCached(cacheKey, { ids: nextIds });
    try {
      const res = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}&id=${encodeURIComponent(modelId)}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to enable model");
    } catch (error) {
      console.log("Error enabling model:", error);
      setDisabledModelIds(prevIds);
      setCached(cacheKey, { ids: prevIds });
      notify.error("Failed to enable model");
    }
  };

  const handleDisableAll = async (ids) => {
    if (!ids.length) return;
    setConfirmState({
      title: "Disable All Models",
      message: `Disable all ${ids.length} models?`,
      confirmText: "Disable All",
      variant: "danger",
      onConfirm: async () => {
        setConfirmState(null);
        const prevIds = disabledModelIds;
        const idsWithWildcard = Array.from(new Set(["*", ...ids]));
        const nextIds = Array.from(new Set([...prevIds, ...idsWithWildcard]));
        setDisabledModelIds(nextIds);
        const cacheKey = `/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
        setCached(cacheKey, { ids: nextIds });
        try {
          const res = await fetch("/api/models/disabled", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ providerAlias: providerStorageAlias, ids: idsWithWildcard }),
          });
          if (!res.ok) throw new Error("Failed to disable all models");
        } catch (error) {
          console.log("Error disabling all models:", error);
          setDisabledModelIds(prevIds);
          setCached(cacheKey, { ids: prevIds });
          notify.error("Failed to disable all models");
        }
      }
    });
  };

  const handleEnableAll = async () => {
    const prevIds = disabledModelIds;
    setDisabledModelIds([]);
    const cacheKey = `/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    setCached(cacheKey, { ids: [] });
    try {
      const res = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to enable all models");
    } catch (error) {
      console.log("Error enabling all models:", error);
      setDisabledModelIds(prevIds);
      setCached(cacheKey, { ids: prevIds });
      notify.error("Failed to enable all models");
    }
  };

  const handleDeleteAllModels = async (modelsList) => {
    if (!modelsList || !modelsList.length) return;
    setConfirmState({
      title: "Delete All Models",
      message: `Are you sure you want to delete all ${modelsList.length} models for this provider?`,
      confirmText: "Delete All",
      variant: "danger",
      onConfirm: async () => {
        setConfirmState(null);
        const prevCustom = customModels;
        const prevAliases = modelAliases;
        const prevDeleted = deletedModelIds;

        const aliasNamesToDelete = modelsList
          .filter((m) => m.source === "alias" && m.alias)
          .map((m) => m.alias);
        const deletedIds = Array.from(new Set([
          "*",
          ...staticModels.map((m) => m.id),
          ...modelsList.map((m) => m.id),
        ]));

        const nextCustom = prevCustom.filter((m) => m.providerAlias !== providerStorageAlias);
        const nextAliases = { ...prevAliases };
        for (const a of aliasNamesToDelete) delete nextAliases[a];
        const nextDeleted = Array.from(new Set([...prevDeleted, ...deletedIds]));

        setCustomModels(nextCustom);
        setCached("/api/models/custom", { models: nextCustom });
        setModelAliases(nextAliases);
        setCached("/api/models/alias", { aliases: nextAliases });
        setDeletedModelIds(nextDeleted);
        setCached(`/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`, { ids: nextDeleted });
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("customModelChanged"));
        }

        try {
          const ops = [
            fetch(`/api/models/custom?providerAlias=${encodeURIComponent(providerStorageAlias)}&all=true`, { method: "DELETE" }),
            ...aliasNamesToDelete.map((a) => fetch(`/api/models/alias?alias=${encodeURIComponent(a)}`, { method: "DELETE" })),
            fetch("/api/models/deleted", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ providerAlias: providerStorageAlias, ids: deletedIds }),
            }),
          ];
          const results = await Promise.allSettled(ops);
          const anyFailed = results.some((r) => r.status !== "fulfilled" || !r.value?.ok);
          if (anyFailed) throw new Error("One or more model deletions failed");
        } catch (error) {
          console.log("Error deleting all models:", error);
          setCustomModels(prevCustom);
          setCached("/api/models/custom", { models: prevCustom });
          setModelAliases(prevAliases);
          setCached("/api/models/alias", { aliases: prevAliases });
          setDeletedModelIds(prevDeleted);
          setCached(`/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`, { ids: prevDeleted });
          notify.error("Failed to delete all models");
        }
      }
    });
  };

  const handleFetchOfficialModels = async () => {
    if (fetchingOfficialModels) return;
    setFetchingOfficialModels(true);
    try {
      const activeConnection = connections.find((conn) => conn.isActive !== false) || connections[0];
      if (!activeConnection && !isFreeNoAuth) {
        alert(translate("Please add an active connection first"));
        return;
      }

      const fetchTargetId = activeConnection ? activeConnection.id : providerId;
      const res = await fetch(`/api/providers/${fetchTargetId}/models`, { cache: "no-store" });
      const data = await res.json();

      if (!res.ok) {
        alert(data.error || translate("Failed to fetch models"));
        return;
      }

      const serverModels = data.models || [];
      if (serverModels.length === 0) {
        alert(data.warning || translate("No models returned"));
        return;
      }

      let cleanServerModels = serverModels.map((sm) => {
        const rawId = sm.id || sm.name || sm.model;
        if (!rawId) return null;
        const cleanId = rawId.replace(new RegExp(`^(${providerStorageAlias}|${providerId})/`), "");
        return {
          id: cleanId,
          name: sm.name || sm.displayName || cleanId,
        };
      }).filter(Boolean);

      if (providerId === "opencode" || providerStorageAlias === "oc" || providerId === "opencode-free") {
        cleanServerModels = cleanServerModels.filter(
          (m) => m.id !== "deepseek-v4-flash-free" && (m.id.endsWith("-free") || m.id.includes("-free") || m.id === "big-pickle")
        );
      }

      const serverModelIds = new Set(cleanServerModels.map((m) => m.id));

      // 1. Mark any static preset models that DO NOT exist on the server as deleted
      const presetIdsToDelete = staticModels
        .map((m) => m.id)
        .filter((id) => !serverModelIds.has(id));

      if (presetIdsToDelete.length > 0) {
        await fetch("/api/models/deleted", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ providerAlias: providerStorageAlias, ids: presetIdsToDelete }),
        });
      }

      // 2. Un-delete wildcard suppression and any server models currently marked deleted
      const idsToUndelete = Array.from(new Set([
        ...(deletedModelIds.includes("*") ? ["*"] : []),
        ...cleanServerModels
          .map((m) => m.id)
          .filter((id) => deletedModelIds.includes(id)),
      ]));

      if (idsToUndelete.length > 0) {
        await fetch("/api/models/deleted", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ providerAlias: providerStorageAlias, ids: idsToUndelete }),
        });
      }

      // 3. For any server model not present in staticModels, batch-add missing entries in one request
      const staticIdSet = new Set(staticModels.map((m) => m.id));
      const existingCustomIds = new Set(
        customModels
          .filter((entry) => entry.providerAlias === providerStorageAlias && (entry.kind || entry.type || "llm") === "llm")
          .map((entry) => entry.id)
      );
      const customsToAdd = [];
      for (const sm of cleanServerModels) {
        if (!staticIdSet.has(sm.id) && !existingCustomIds.has(sm.id)) {
          existingCustomIds.add(sm.id);
          customsToAdd.push({
            providerAlias: providerStorageAlias,
            id: sm.id,
            type: "llm",
            name: sm.name,
          });
        }
      }
      if (customsToAdd.length > 0) {
        const addRes = await fetch("/api/models/custom", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ providerAlias: providerStorageAlias, models: customsToAdd }),
        });
        if (!addRes.ok) {
          const addErr = await addRes.json().catch(() => ({}));
          throw new Error(addErr.error || "Failed to save fetched models");
        }
      }

      // 4. Batch-remove any custom models for this provider that do NOT exist on the server
      const customIdsToDelete = customModels
        .filter((entry) => entry.providerAlias === providerStorageAlias && (entry.kind || entry.type || "llm") === "llm" && !serverModelIds.has(entry.id))
        .map((entry) => entry.id);
      if (customIdsToDelete.length > 0) {
        const delRes = await fetch("/api/models/custom", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            providerAlias: providerStorageAlias,
            ids: customIdsToDelete,
            type: "llm",
          }),
        });
        if (!delRes.ok) {
          const delErr = await delRes.json().catch(() => ({}));
          throw new Error(delErr.error || "Failed to remove obsolete models");
        }
      }

      await Promise.all([fetchDeletedModels(), fetchCustomModels()]);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("customModelChanged"));
      }
    } catch (error) {
      console.log("Error fetching official models:", error);
      alert(translate("Error fetching models") + ": " + error.message);
    } finally {
      setFetchingOfficialModels(false);
    }
  };

  // Define callbacks BEFORE the useEffect that uses them
  const fetchAliases = useCallback(async () => {
    try {
      const data = await fetchJsonCached("/api/models/alias", { force: true });
      if (data) {
        setModelAliases(data.aliases || {});
      }
    } catch (error) {
      console.log("Error fetching aliases:", error);
    }
  }, []);

  const fetchCustomModels = useCallback(async () => {
    try {
      const data = await fetchJsonCached("/api/models/custom", { force: true, fetchOptions: { cache: "no-store" } });
      if (data) {
        setCustomModels(data.models || []);
      }
    } catch (error) {
      console.log("Error fetching custom models:", error);
    }
  }, []);

  // Fetch free models from Kilo API for kilocode provider
  useEffect(() => {
    if (providerId !== "kilocode" || loading || catalogId) return;
    fetch("/api/providers/kilo/free-models")
      .then((res) => res.json())
      .then((data) => { if (data.models?.length) setKiloFreeModels(data.models); })
      .catch((error) => console.warn("Failed to load free models", error.name));
  }, [providerId, loading, catalogId]);

  const fetchConnections = useCallback(async () => {
    try {
      const [connectionsData, nodesData, proxyPoolsData, settingsData] = await Promise.all([
        fetchJsonCached("/api/providers", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null),
        fetchJsonCached("/api/provider-nodes", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null),
        fetchJsonCached("/api/proxy-pools?isActive=true", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null),
        useSettingsStore.getState().fetchSettings().catch(() => ({})),
      ]);
      if (connectionsData) {
        const filtered = (connectionsData.connections || []).filter(c => c.provider === providerId);
        setConnections(filtered);
        setIsLocalhost(connectionsData.isLocalhost === true);
      }
      if (proxyPoolsData) {
        setProxyPools(proxyPoolsData.proxyPools || []);
      }
      const settingsObj = settingsData || {};
      // Load per-provider strategy override
      const override = (settingsObj.providerStrategies || {})[providerId] || {};
      setProviderStrategy(override.fallbackStrategy || null);
      setProviderStickyLimit(override.stickyRoundRobinLimit != null ? String(override.stickyRoundRobinLimit) : "1");
      // Load per-provider thinking config
      const thinkingCfg = (settingsObj.providerThinking || {})[providerId] || {};
      setThinkingMode(thinkingCfg.mode || "auto");
      if (isCompatible) {
        setProviderTranslateEnabled(settingsObj.userMessageTranslation?.providerEnabled?.[providerId] === true);
      }
      const autoPingSettingsKey = AUTO_PING_SETTINGS_KEYS[providerId];
      const apCfg = autoPingSettingsKey ? settingsObj[autoPingSettingsKey] || {} : {};
      setAutoPing({ enabled: apCfg.enabled === true, connections: apCfg.connections || {}, schedules: apCfg.schedules || {} });
      if (nodesData) {
        let node = (nodesData.nodes || []).find((entry) => entry.id === providerId) || null;

        // Newly created compatible nodes can be briefly unavailable on one worker.
        // Retry a few times before showing "Provider not found".
        if (!node && isCompatible) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            const retryData = await fetchJsonCached("/api/provider-nodes", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null);
            node = (retryData?.nodes || []).find((entry) => entry.id === providerId) || null;
            if (node) break;
          }
        }

        setProviderNode(node);
      }
    } catch (error) {
      console.log("Error fetching connections:", error);
    } finally {
      setLoading(false);
    }
  }, [providerId, isCompatible]);

  const handleUpdateNode = async (formData) => {
    const prevNode = providerNode;
    const optimisticNode = prevNode ? { ...prevNode, ...formData } : null;
    if (optimisticNode) {
      setProviderNode(optimisticNode);
      setCached("/api/provider-nodes", (prev) =>
        prev?.nodes ? { ...prev, nodes: prev.nodes.map((n) => (n.id === providerId ? optimisticNode : n)) } : prev
      );
    }
    setShowEditNodeModal(false);

    try {
      const res = await fetch(`/api/provider-nodes/${providerId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update provider node");
      setProviderNode(data.node);
      setCached("/api/provider-nodes", (prev) =>
        prev?.nodes ? { ...prev, nodes: prev.nodes.map((n) => (n.id === providerId ? data.node : n)) } : prev
      );
    } catch (error) {
      console.log("Error updating provider node:", error);
      setProviderNode(prevNode);
      if (prevNode) {
        setCached("/api/provider-nodes", (prev) =>
          prev?.nodes ? { ...prev, nodes: prev.nodes.map((n) => (n.id === providerId ? prevNode : n)) } : prev
        );
      }
      notify.error("Failed to update provider node");
    }
  };

  const saveProviderStrategy = async (strategy, stickyLimit) => {
    try {
      const store = useSettingsStore.getState();
      const settingsData = store.settings || (await store.fetchSettings()) || {};
      const current = settingsData.providerStrategies || {};

      // Build override: null strategy means remove override, use global
      const override = {};
      if (strategy) override.fallbackStrategy = strategy;
      if (strategy === "round-robin" && stickyLimit !== "") {
        override.stickyRoundRobinLimit = Number(stickyLimit) || 3;
      }

      const updated = { ...current };
      if (Object.keys(override).length === 0) {
        delete updated[providerId];
      } else {
        updated[providerId] = override;
      }

      store.setLocalSettings({ providerStrategies: updated });
      await store.patchSettings({ providerStrategies: updated });
    } catch (error) {
      console.log("Error saving provider strategy:", error);
    }
  };

  const handleRoundRobinToggle = (enabled) => {
    const strategy = enabled ? "round-robin" : null;
    const sticky = enabled ? (providerStickyLimit || "1") : providerStickyLimit;
    if (enabled && !providerStickyLimit) setProviderStickyLimit("1");
    setProviderStrategy(strategy);
    saveProviderStrategy(strategy, sticky);
  };

  const handleStickyLimitChange = (value) => {
    setProviderStickyLimit(value);
    saveProviderStrategy("round-robin", value);
  };

  const saveThinkingConfig = async (mode) => {
    try {
      const store = useSettingsStore.getState();
      const settingsData = store.settings || (await store.fetchSettings()) || {};
      const current = settingsData.providerThinking || {};
      const updated = { ...current };
      if (!mode || mode === "auto") {
        delete updated[providerId];
      } else {
        updated[providerId] = { mode };
      }
      store.setLocalSettings({ providerThinking: updated });
      await store.patchSettings({ providerThinking: updated });
    } catch (error) {
      console.log("Error saving thinking config:", error);
    }
  };

  const handleThinkingModeChange = (mode) => {
    setThinkingMode(mode);
    saveThinkingConfig(mode);
  };

  const saveAutoPing = async (next) => {
    const autoPingSettingsKey = AUTO_PING_SETTINGS_KEYS[providerId];
    if (!autoPingSettingsKey) return;

    const prev = autoPing;
    setAutoPing(next);
    const store = useSettingsStore.getState();
    const prevStore = store.setLocalSettings({ [autoPingSettingsKey]: next });
    try {
      const updated = await store.patchSettings({ [autoPingSettingsKey]: next });
      if (!updated) throw new Error("Failed to save auto-ping config");
    } catch (error) {
      console.log("Error saving auto-ping config:", error);
      setAutoPing(prev);
      if (prevStore) store.setLocalSettings(prevStore);
    }
  };

  const handleSaveAutoPing = (connectionId, { reactive, schedule }) => {
    saveAutoPing({
      ...autoPing,
      connections: { ...autoPing.connections, [connectionId]: reactive },
      schedules: { ...autoPing.schedules, [connectionId]: schedule },
    });
  };

  useEffect(() => {
    void (async () => {
      await Promise.all([
        fetchConnections(),
        fetchAliases(),
        fetchCustomModels(),
        fetchDisabledModels(),
        fetchDeletedModels(),
        fetchModelOverrides(),
      ]);
    })();
  }, [fetchConnections, fetchAliases, fetchCustomModels, fetchDisabledModels, fetchDeletedModels, fetchModelOverrides]);

  const loadCatalog = useCallback(async (force = false) => {
    const requestId = ++catalogRequest.current;
    setRefreshingModels(!!catalogId);
    setLiveModelsError(null);
    if (!force) {
      setLiveModels([]);
      setLastModelSync(null);
    }
    if (!catalogId) return;
    try {
      const response = await fetch(`/api/providers/${encodeURIComponent(catalogId)}/models`, {
        method: force ? "POST" : "GET", cache: "no-store",
      });
      const data = await response.json();
      if (requestId !== catalogRequest.current) return;
      if (!response.ok || data.provider !== providerId) throw new Error(data.error || "Could not load models");
      if (data.warning) setLiveModelsError(data.warning);
      if (data.syncedAt) setLastModelSync(data.syncedAt);
      if (!data.models?.length) return;
      const prefixed = ["nous", "qoder", "qoder-cn"].includes(providerId);
      const models = data.models.map((model) => prefixed && model.id.startsWith(`${providerId}/`)
        ? { ...model, id: model.id.slice(providerId.length + 1) }
        : model);
      setLiveModels(mergeCatalogModels(providerId, models));
    } catch (error) {
      if (requestId === catalogRequest.current) setLiveModelsError(error.message);
    } finally {
      if (requestId === catalogRequest.current) setRefreshingModels(false);
    }
  }, [catalogId, providerId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadCatalog();
    return () => { catalogRequest.current++; };
  }, [loadCatalog, catalogUpdatedAt]);

  // Fetch suggested models from provider's public API (if configured)
  useEffect(() => {
    const fetcher = (OAUTH_PROVIDERS[providerId] || APIKEY_PROVIDERS[providerId] || FREE_PROVIDERS[providerId] || FREE_TIER_PROVIDERS[providerId])?.modelsFetcher;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSuggestedModels([]);
    if (loading || !fetcher || catalogId) return;
    let cancelled = false;
    fetchSuggestedModels(fetcher).then((models) => {
      if (!cancelled) setSuggestedModels(models);
    });
    return () => { cancelled = true; };
  }, [providerId, loading, catalogId]);

  const handleSetAlias = async (modelId, alias, providerAliasOverride = providerAlias) => {
    const fullModel = `${providerAliasOverride}/${modelId}`;
    const prevAliases = modelAliases;
    const nextAliases = { ...prevAliases, [alias]: fullModel };
    setModelAliases(nextAliases);
    setCached("/api/models/alias", { aliases: nextAliases });
    try {
      const res = await fetch("/api/models/alias", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: fullModel, alias }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to set alias");
      }
    } catch (error) {
      console.log("Error setting alias:", error);
      setModelAliases(prevAliases);
      setCached("/api/models/alias", { aliases: prevAliases });
      notify.error(error?.message || "Failed to set alias");
    }
  };

  const handleDeleteAlias = async (alias) => {
    const prevAliases = modelAliases;
    const nextAliases = { ...prevAliases };
    delete nextAliases[alias];
    setModelAliases(nextAliases);
    setCached("/api/models/alias", { aliases: nextAliases });
    try {
      const res = await fetch(`/api/models/alias?alias=${encodeURIComponent(alias)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete alias");
    } catch (error) {
      console.log("Error deleting alias:", error);
      setModelAliases(prevAliases);
      setCached("/api/models/alias", { aliases: prevAliases });
      notify.error("Failed to delete alias");
    }
  };

  // `transport` pins a realtime STT dispatch marker (shared whitelist
  // STT_TRANSPORT_META); the API only honours it on type "stt" records.
  const handleAddCustomModel = async (modelId, type = "llm", providerAliasOverride = providerStorageAlias, caps, transport) => {
    const prevModels = customModels;
    const prevDeleted = deletedModelIds;
    const deletedCacheKey = `/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    const shouldClearDeleted =
      providerAliasOverride === providerStorageAlias &&
      (prevDeleted.includes("*") || prevDeleted.includes(modelId));
    const nextDeleted = shouldClearDeleted
      ? prevDeleted.filter((id) => id !== "*" && id !== modelId)
      : prevDeleted;
    const optimisticEntry = {
      providerAlias: providerAliasOverride,
      id: modelId,
      type,
      kind: type,
      ...(caps ? { caps } : {}),
      ...(transport ? { transport } : {}),
    };
    const nextModels = [...prevModels, optimisticEntry];
    setCustomModels(nextModels);
    setCached("/api/models/custom", { models: nextModels });
    if (shouldClearDeleted) {
      setDeletedModelIds(nextDeleted);
      setCached(deletedCacheKey, { ids: nextDeleted });
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("customModelChanged"));

    try {
      const res = await fetch("/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: providerAliasOverride, id: modelId, type, ...(caps ? { caps } : {}), ...(transport ? { transport } : {}) }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to add custom model");
      }
    } catch (error) {
      console.log("Error adding custom model:", error);
      setCustomModels(prevModels);
      setCached("/api/models/custom", { models: prevModels });
      if (shouldClearDeleted) {
        setDeletedModelIds(prevDeleted);
        setCached(deletedCacheKey, { ids: prevDeleted });
      }
      notify.error(error?.message || "Failed to add custom model");
    }
  };

  const handleAddCustomModelsBatch = async (
    items,
    providerAliasOverride = providerStorageAlias,
    { allowUpdateExisting = false } = {}
  ) => {
    const normalizedMap = new Map();
    for (const rawItem of items || []) {
      const isObj = rawItem && typeof rawItem === "object";
      const rawId = isObj ? rawItem.id : rawItem;
      const modelId = typeof rawId === "string" ? rawId.trim() : "";
      if (!modelId) continue;
      const type = (isObj && rawItem.type) || "llm";
      const name = isObj && typeof rawItem.name === "string" && rawItem.name.trim() ? rawItem.name.trim() : undefined;
      const caps = isObj ? rawItem.caps : undefined;
      const transport = isObj ? rawItem.transport : undefined;
      normalizedMap.set(`${modelId}|${type}`, {
        providerAlias: providerAliasOverride,
        id: modelId,
        type,
        kind: type,
        ...(name ? { name } : {}),
        ...(caps ? { caps } : {}),
        ...(transport ? { transport } : {}),
      });
    }

    const dedupedItems = Array.from(normalizedMap.values());
    if (dedupedItems.length === 0) return { addedCount: 0, totalCount: 0 };

    const prevModels = customModels;
    const prevDeleted = deletedModelIds;
    const deletedCacheKey = `/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`;

    const existingMap = new Map();
    for (let idx = 0; idx < prevModels.length; idx += 1) {
      const entry = prevModels[idx];
      if (entry.providerAlias !== providerAliasOverride) continue;
      existingMap.set(`${entry.id}|${entry.kind || entry.type || "llm"}`, idx);
    }

    const newEntries = [];
    const updatedMap = new Map();
    const payloadItems = [];

    for (const item of dedupedItems) {
      const key = `${item.id}|${item.type}`;
      const existingIdx = existingMap.get(key);
      if (existingIdx === undefined) {
        newEntries.push(item);
        payloadItems.push(item);
      } else if (allowUpdateExisting) {
        const prevEntry = prevModels[existingIdx];
        updatedMap.set(existingIdx, {
          ...prevEntry,
          ...(item.name ? { name: item.name } : {}),
          ...(item.caps ? { caps: item.caps } : {}),
          ...(item.transport ? { transport: item.transport } : {}),
        });
        payloadItems.push(item);
      }
    }

    if (payloadItems.length === 0) return { addedCount: 0, totalCount: 0 };

    const nextModels = [
      ...prevModels.map((entry, idx) => updatedMap.get(idx) || entry),
      ...newEntries,
    ];
    const importedIds = new Set(payloadItems.map((entry) => entry.id));
    const shouldClearDeleted =
      providerAliasOverride === providerStorageAlias &&
      (prevDeleted.includes("*") || prevDeleted.some((id) => importedIds.has(id)));
    const nextDeleted = shouldClearDeleted
      ? prevDeleted.filter((id) => id !== "*" && !importedIds.has(id))
      : prevDeleted;

    setCustomModels(nextModels);
    setCached("/api/models/custom", { models: nextModels });
    if (shouldClearDeleted) {
      setDeletedModelIds(nextDeleted);
      setCached(deletedCacheKey, { ids: nextDeleted });
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("customModelChanged"));

    try {
      const res = await fetch("/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: providerAliasOverride, models: payloadItems }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to add custom models");
      }
      return { addedCount: newEntries.length, totalCount: payloadItems.length };
    } catch (error) {
      console.log("Error adding custom models:", error);
      setCustomModels(prevModels);
      setCached("/api/models/custom", { models: prevModels });
      if (shouldClearDeleted) {
        setDeletedModelIds(prevDeleted);
        setCached(deletedCacheKey, { ids: prevDeleted });
      }
      notify.error(error?.message || "Failed to add custom models");
      throw error;
    }
  };

  const handleDeleteCustomModel = async (modelId, type = "llm", providerAliasOverride = providerStorageAlias) => {
    const prevModels = customModels;
    const prevDeleted = deletedModelIds;
    const shouldMarkDeleted = !isCompatible && type === "llm";
    const isCurrentProvider = providerAliasOverride === providerStorageAlias;
    const deletedCacheKey = `/api/models/deleted?providerAlias=${encodeURIComponent(providerStorageAlias)}`;
    const nextModels = prevModels.filter(
      (m) => !(m.providerAlias === providerAliasOverride && m.id === modelId && (m.kind || m.type || "llm") === type)
    );
    const nextDeleted = shouldMarkDeleted && isCurrentProvider && !prevDeleted.includes(modelId)
      ? [...prevDeleted, modelId]
      : prevDeleted;
    setCustomModels(nextModels);
    setCached("/api/models/custom", { models: nextModels });
    if (shouldMarkDeleted && isCurrentProvider) {
      setDeletedModelIds(nextDeleted);
      setCached(deletedCacheKey, { ids: nextDeleted });
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("customModelChanged"));

    try {
      const params = new URLSearchParams({ providerAlias: providerAliasOverride, id: modelId, type });
      const ops = [fetch(`/api/models/custom?${params}`, { method: "DELETE" })];
      if (shouldMarkDeleted) {
        ops.push(
          fetch("/api/models/deleted", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ providerAlias: providerAliasOverride, ids: [modelId] }),
          })
        );
      }
      const results = await Promise.all(ops);
      if (results.some((res) => !res.ok)) throw new Error("Failed to delete custom model");
    } catch (error) {
      console.log("Error deleting custom model:", error);
      setCustomModels(prevModels);
      setCached("/api/models/custom", { models: prevModels });
      if (shouldMarkDeleted && isCurrentProvider) {
        setDeletedModelIds(prevDeleted);
        setCached(deletedCacheKey, { ids: prevDeleted });
      }
      notify.error("Failed to delete custom model");
    }
  };

  // Fetch Qoder model list and automatically add to available models
  const handleImportQoderModels = async () => {
    if (importingQoderModels) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) {
      alert(translate("Please add an active Qoder connection first"));
      return;
    }

    setImportingQoderModels(true);
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || translate("Failed to fetch models"));
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        alert(translate("No models returned"));
        return;
      }

      if (providerId === "qoder" || providerId === "qoder-cn") {
        const batchItems = [];
        const seenIds = new Set();
        for (const model of models) {
          const id = model.id?.replace(/^(qoder-cn|qoder)\//, "");
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          batchItems.push({ id, type: "llm", name: model.name || id });
        }
        if (batchItems.length > 0) {
          await handleAddCustomModelsBatch(batchItems, providerStorageAlias, { allowUpdateExisting: true });
        }
        await fetchCustomModels();
        window.dispatchEvent(new CustomEvent("customModelChanged"));
        alert(translate("Successfully updated") + ` ${batchItems.length} ` + translate("models"));
        return;
      }

      const batchItems = [];
      for (const model of models) {
        const modelId = model.id || model.name;
        if (!modelId) continue;

        // Qoder model ID format may be "qoder/auto", "qoder-cn/auto" or "auto",
        // need to remove the provider prefix before storing.
        const cleanModelId = modelId.replace(/^(qoder-cn|qoder)\//, "");
        const alreadyExists = customModels.some(
          (entry) => entry.providerAlias === providerStorageAlias && entry.id === cleanModelId && (entry.kind || entry.type || "llm") === "llm"
        ) || Object.values(modelAliases).includes(`${providerStorageAlias}/${cleanModelId}`);
        if (alreadyExists) {
          continue;
        }
        batchItems.push({ id: cleanModelId, type: "llm" });
      }

      const { addedCount: importedCount } = await handleAddCustomModelsBatch(batchItems, providerStorageAlias);
      
      if (importedCount === 0) {
        alert(translate("All models already exist, no new models added"));
      } else {
        alert(translate("Successfully added") + ` ${importedCount} ` + translate("models"));
      }
    } catch (error) {
      console.log("Error importing Qoder models:", error);
      alert(translate("Error fetching models") + ": " + error.message);
    } finally {
      setImportingQoderModels(false);
    }
  };
  // Fetch the live Cline /models catalog and add every model not yet present.
  // Cline and ClinePass share the same catalog endpoint (api.cline.bot/api/v1/models).
  const handleImportClineModels = async () => {
    if (importingClineModels) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) {
      alert(translate("Please add an active Cline connection first"));
      return;
    }
    setImportingClineModels(true);
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || translate("Failed to fetch models"));
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        alert(translate("No models returned"));
        return;
      }
      const batchItems = [];
      for (const model of models) {
        const modelId = model.id || model.name;
        if (!modelId) continue;
        const alreadyExists = customModels.some(
          (entry) => entry.providerAlias === providerStorageAlias && entry.id === modelId && (entry.kind || entry.type || "llm") === "llm"
        ) || Object.values(modelAliases).includes(`${providerStorageAlias}/${modelId}`);
        if (alreadyExists) {
          continue;
        }
        batchItems.push({ id: modelId, type: "llm" });
      }
      const { addedCount: importedCount } = await handleAddCustomModelsBatch(batchItems, providerStorageAlias);
      if (importedCount === 0) {
        alert(translate("All models already exist, no new models added"));
      } else {
        alert(translate("Successfully added") + ` ${importedCount} ` + translate("models"));
      }
    } catch (error) {
      console.log("Error importing Cline models:", error);
      alert(translate("Error fetching models") + ": " + error.message);
    } finally {
      setImportingClineModels(false);
    }
  };

  const handleRunOneByOneTest = async () => {
    if (oneByOneRunning || connections.length === 0) return;

    const queuedState = Object.fromEntries(
      connections.map((connection) => [connection.id, { state: "queued", error: null }]),
    );

    stopOneByOneRef.current = false;
    setOneByOneRunning(true);
    setOneByOneStopping(false);
    setOneByOneCurrentConnectionId(null);
    setOneByOneResults(queuedState);
    setOneByOneSummary({ total: connections.length, completed: 0, passed: 0, failed: 0, stopped: false });

    let passed = 0;
    let failed = 0;

    try {
      for (let index = 0; index < connections.length; index += 1) {
        if (stopOneByOneRef.current) {
          setOneByOneSummary({
            total: connections.length,
            completed: index,
            passed,
            failed,
            stopped: true,
          });
          break;
        }

        const connection = connections[index];
        setOneByOneCurrentConnectionId(connection.id);
        setOneByOneResults((prev) => ({
          ...prev,
          [connection.id]: { state: "testing", error: null },
        }));

        try {
          const res = await fetch(`/api/providers/${connection.id}/test`, { method: "POST" });
          const data = await res.json();
          const valid = !!data.valid;

          if (valid) {
            passed += 1;
          } else {
            failed += 1;
          }

          setOneByOneResults((prev) => ({
            ...prev,
            [connection.id]: {
              state: valid ? "success" : "failed",
              error: valid ? null : (data.error || null),
            },
          }));
        } catch (error) {
          failed += 1;
          setOneByOneResults((prev) => ({
            ...prev,
            [connection.id]: {
              state: "failed",
              error: error.message || "Test failed",
            },
          }));
        }

        setOneByOneSummary({
          total: connections.length,
          completed: index + 1,
          passed,
          failed,
          stopped: false,
        });

        if (index < connections.length - 1) {
          await sleep(ONE_BY_ONE_DELAY_MS);
        }
      }
    } finally {
      setOneByOneCurrentConnectionId(null);
      setOneByOneRunning(false);
      setOneByOneStopping(false);
      stopOneByOneRef.current = false;
    }
  };

  const handleStopOneByOneTest = () => {
    if (!oneByOneRunning) return;
    stopOneByOneRef.current = true;
    setOneByOneStopping(true);
  };

  const handleDelete = async (id) => {
    setConfirmState({
      title: "Delete Connection",
      message: "Delete this connection?",
      onConfirm: async () => {
        setConfirmState(null);
        const prevConns = connections;
        const nextConns = prevConns.filter((c) => c.id !== id);
        setConnections(nextConns);
        syncProvidersCache(nextConns);
        try {
          const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
          if (!res.ok) throw new Error("Failed to delete connection");
        } catch (error) {
          console.log("Error deleting connection:", error);
          setConnections(prevConns);
          syncProvidersCache(prevConns);
          notify.error("Failed to delete connection");
        }
      }
    });
  };

  const effectiveSelectedIds = selectedConnectionIds.filter((id) =>
    connections.some((conn) => conn.id === id)
  );

  const handleBulkDelete = () => {
    const count = effectiveSelectedIds.length;
    if (count === 0) return;
    setConfirmState({
      title: `Delete ${count} Connection${count > 1 ? "s" : ""}`,
      message: `Delete ${count} connection${count > 1 ? "s" : ""}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmState(null);
        const prevConns = connections;
        const idsToDelete = [...effectiveSelectedIds];
        const deleteSet = new Set(idsToDelete);
        const remainingConns = prevConns.filter((c) => !deleteSet.has(c.id));
        setConnections(remainingConns);
        syncProvidersCache(remainingConns);
        setSelectedConnectionIds([]);

        const results = await Promise.allSettled(
          idsToDelete.map((id) => fetch(`/api/providers/${id}`, { method: "DELETE" }))
        );
        const failedIds = new Set();
        results.forEach((r, idx) => {
          if (r.status !== "fulfilled" || !r.value?.ok) {
            failedIds.add(idsToDelete[idx]);
          }
        });
        if (failedIds.size > 0) {
          const restored = prevConns.filter((c) => !deleteSet.has(c.id) || failedIds.has(c.id));
          setConnections(restored);
          syncProvidersCache(restored);
          notify.error(`Deleted ${idsToDelete.length - failedIds.size} connection(s), ${failedIds.size} failed.`);
        }
      }
    });
  };

  const handleOAuthSuccess = () => {
    fetchConnections();
    setShowOAuthModal(false);
    setReconnectConnectionId(null);
  };

  const closeOAuthModal = () => {
    setShowOAuthModal(false);
    setReconnectConnectionId(null);
  };

  const handleReconnect = (connection) => {
    setShowEditModal(false);
    setReconnectConnectionId(connection.id);
    setShowOAuthModal(true);
  };

  const handleIFlowCookieSuccess = () => {
    fetchConnections();
    setShowIFlowCookieModal(false);
  };

  const handleSaveApiKey = async (formData) => {
    setAddConnectionError("");
    try {
      const res = await fetch("/api/providers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId, ...formData }),
      });

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (res.ok) {
        if (data?.connection) {
          if (data.isLocalhost !== undefined) setIsLocalhost(data.isLocalhost === true);
          const nextConns = connections.some((c) => c.id === data.connection.id)
            ? connections.map((c) => (c.id === data.connection.id ? data.connection : c))
            : [...connections, data.connection];
          setConnections(nextConns);
          setCached("/api/providers", (prev) => {
            if (!prev?.connections) return prev;
            const other = prev.connections.filter((c) => c.provider !== providerId);
            return {
              ...prev,
              ...(data.isLocalhost !== undefined ? { isLocalhost: data.isLocalhost === true } : {}),
              connections: [...other, ...nextConns],
            };
          });
        } else {
          fetchConnections();
        }
        setShowAddApiKeyModal(false);
        return;
      }

      setAddConnectionError(data?.error || "Failed to save connection");
    } catch (error) {
      console.log("Error saving connection:", error);
      setAddConnectionError("Failed to save connection");
    }
  };

  const handleUpdateConnection = async (formData) => {
    const targetId = selectedConnection?.id;
    if (!targetId) return;
    const prevConns = connections;
    const optimisticConns = prevConns.map((c) =>
      c.id === targetId
        ? {
            ...c,
            ...formData,
            providerSpecificData: {
              ...(c.providerSpecificData || {}),
              ...(formData.providerSpecificData || {}),
              ...(formData.proxyPoolId !== undefined ? { proxyPoolId: formData.proxyPoolId || null } : {}),
            },
          }
        : c
    );
    setConnections(optimisticConns);
    syncProvidersCache(optimisticConns);
    setShowEditModal(false);

    try {
      const res = await fetch(`/api/providers/${targetId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || "Failed to update connection");
      if (data?.connection) {
        const syncedConns = optimisticConns.map((c) => (c.id === targetId ? data.connection : c));
        setConnections(syncedConns);
        syncProvidersCache(syncedConns);
      }
    } catch (error) {
      console.log("Error updating connection:", error);
      setConnections(prevConns);
      syncProvidersCache(prevConns);
      notify.error(error?.message || "Failed to update connection");
    }
  };

  const handleUpdateConnectionStatus = async (id, isActive) => {
    const prevConns = connections;
    const nextConns = prevConns.map((c) => (c.id === id ? { ...c, isActive } : c));
    setConnections(nextConns);
    syncProvidersCache(nextConns);
    try {
      const res = await fetch(`/api/providers/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (!res.ok) throw new Error("Failed to update connection status");
    } catch (error) {
      console.log("Error updating connection status:", error);
      setConnections(prevConns);
      syncProvidersCache(prevConns);
      notify.error("Failed to update connection status");
    }
  };

  const handleSwapPriority = async (index1, index2) => {
    // Optimistic update state
    const prevConns = connections;
    const newConnections = [...connections];
    [newConnections[index1], newConnections[index2]] = [newConnections[index2], newConnections[index1]];
    setConnections(newConnections);
    syncProvidersCache(newConnections);

    try {
      await Promise.all([
        fetch(`/api/providers/${newConnections[index1].id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ priority: index1 }),
        }),
        fetch(`/api/providers/${newConnections[index2].id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ priority: index2 }),
        }),
      ]);
    } catch (error) {
      console.log("Error swapping priority:", error);
      setConnections(prevConns);
      syncProvidersCache(prevConns);
      notify.error("Failed to reorder connections");
    }
  };

  const selectedConnections = connections.filter((conn) => effectiveSelectedIds.includes(conn.id));
  const allSelected = connections.length > 0 && effectiveSelectedIds.length === connections.length;

  const toggleSelectConnection = (connectionId) => {
    setSelectedConnectionIds((prev) => (
      prev.includes(connectionId)
        ? prev.filter((id) => id !== connectionId)
        : [...prev, connectionId]
    ));
  };

  const toggleSelectAllConnections = () => {
    if (allSelected) {
      setSelectedConnectionIds([]);
      return;
    }
    setSelectedConnectionIds(connections.map((conn) => conn.id));
  };

  const clearSelection = () => {
    setSelectedConnectionIds([]);
    setBulkProxyPoolId("__none__");
  };

  const selectedProxySummary = (() => {
    if (selectedConnections.length === 0) return "";
    const poolIds = new Set(selectedConnections.map((conn) => conn.providerSpecificData?.proxyPoolId || "__none__"));
    if (poolIds.size === 1) {
      const onlyId = [...poolIds][0];
      if (onlyId === "__none__") return "All selected currently unbound";
      const pool = proxyPools.find((p) => p.id === onlyId);
      return `All selected currently bound to ${pool?.name || onlyId}`;
    }
    return "Selected connections have mixed proxy bindings";
  })();

  const openBulkProxyModal = () => {
    if (selectedConnections.length === 0) return;
    const uniquePoolIds = [...new Set(selectedConnections.map((conn) => conn.providerSpecificData?.proxyPoolId || "__none__"))];
    setBulkProxyPoolId(uniquePoolIds.length === 1 ? uniquePoolIds[0] : "__none__");
    setShowBulkProxyModal(true);
  };

  const closeBulkProxyModal = () => {
    if (bulkUpdatingProxy) return;
    setShowBulkProxyModal(false);
  };

  const applyProxyAssignments = async (assignments) => {
    const prevConns = connections;
    const assignMap = new Map(assignments.map((a) => [a.connectionId, a.proxyPoolId]));
    const optimisticConns = prevConns.map((c) =>
      assignMap.has(c.id)
        ? { ...c, providerSpecificData: { ...c.providerSpecificData, proxyPoolId: assignMap.get(c.id) === "__none__" ? null : assignMap.get(c.id) } }
        : c
    );
    setConnections(optimisticConns);
    syncProvidersCache(optimisticConns);
    setShowBulkProxyModal(false);

    const results = await Promise.allSettled(
      assignments.map(({ connectionId, proxyPoolId }) =>
        fetch(`/api/providers/${connectionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ proxyPoolId }),
        })
      )
    );
    const failedIds = new Set();
    results.forEach((r, idx) => {
      if (r.status !== "fulfilled" || !r.value?.ok) {
        failedIds.add(assignments[idx].connectionId);
      }
    });
    if (failedIds.size > 0) {
      const prevById = new Map(prevConns.map((c) => [c.id, c]));
      const reconciled = optimisticConns.map((c) => (failedIds.has(c.id) ? prevById.get(c.id) || c : c));
      setConnections(reconciled);
      syncProvidersCache(reconciled);
      notify.error(`Updated with ${failedIds.size} failed request(s).`);
    }
  };

  const handleApplySinglePool = (proxyPoolId) => {
    const targets = connections.map((c) => ({ connectionId: c.id, proxyPoolId }));
    return applyProxyAssignments(targets);
  };

  const handleApplyOneToOne = () => {
    const activePools = proxyPools.filter((p) => p.isActive === true);
    if (activePools.length === 0) {
      alert("No active proxy pools available.");
      return;
    }
    const targets = connections.map((c, i) => ({
      connectionId: c.id,
      proxyPoolId: activePools[i % activePools.length].id,
    }));
    return applyProxyAssignments(targets);
  };


  const isSelected = (connectionId) => effectiveSelectedIds.includes(connectionId);

  const connectionsList = (
    <div className="flex min-w-0 flex-col divide-y divide-black/[0.03] dark:divide-white/[0.03] max-h-[500px] overflow-y-auto pr-1">
      {connections
        .map((conn, index) => (
          <div key={conn.id} className="flex min-w-0 items-stretch">
            <div className="flex shrink-0 items-start pl-1 pt-3 sm:items-center sm:pl-2 sm:pt-0">
              <input
                type="checkbox"
                checked={isSelected(conn.id)}
                onChange={() => toggleSelectConnection(conn.id)}
                className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
              />
            </div>
            <div className="flex-1 min-w-0">
              <ConnectionRow
                connection={conn}
                proxyPools={proxyPools}
                isOAuth={isOAuth}
                isFirst={index === 0}
                isLast={index === connections.length - 1}
                onMoveUp={() => handleSwapPriority(index, index - 1)}
                onMoveDown={() => handleSwapPriority(index, index + 1)}
                onToggleActive={(isActive) => handleUpdateConnectionStatus(conn.id, isActive)}
                autoPing={AUTO_PING_SETTINGS_KEYS[providerId] && conn.authType === "oauth" ? {
                  isActive: autoPing.connections[conn.id] === true || autoPing.schedules?.[conn.id]?.enabled === true,
                  reactiveOn: autoPing.connections[conn.id] === true,
                  provider: providerId,
                  scheduleOn: autoPing.schedules?.[conn.id]?.enabled === true,
                  scheduleSummary: getScheduleSlotLabels(autoPing.schedules?.[conn.id]).join(" / "),
                  onConfigure: () => setScheduleConnection(conn),
                } : null}
                onUpdateProxy={async (proxyPoolId) => {
                  const prevConns = connections;
                  const nextPool = proxyPoolId || null;
                  const optimisticConns = prevConns.map((c) =>
                    c.id === conn.id
                      ? { ...c, providerSpecificData: { ...c.providerSpecificData, proxyPoolId: nextPool } }
                      : c
                  );
                  setConnections(optimisticConns);
                  syncProvidersCache(optimisticConns);
                  try {
                    const res = await fetch(`/api/providers/${conn.id}`, {
                      method: "PUT",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ proxyPoolId: nextPool }),
                    });
                    if (!res.ok) throw new Error("Failed to update proxy");
                  } catch (error) {
                    console.log("Error updating proxy:", error);
                    setConnections(prevConns);
                    syncProvidersCache(prevConns);
                    notify.error("Failed to update proxy assignment");
                  }
                }}
                onViewJson={isLocalhost && !isCustomProviderId(providerId) ? () => setJsonModalConnection(conn) : null}
                onEdit={() => {
                  setSelectedConnection(conn);
                  setShowEditModal(true);
                }}
                onDelete={() => handleDelete(conn.id)}
                oneByOneStatus={oneByOneResults[conn.id] || null}
              />
            </div>
          </div>
        ))}
    </div>
  );

  const activePools = proxyPools.filter((p) => p.isActive === true);

  const bulkActionModal = (
    <Modal
      isOpen={showBulkProxyModal}
      onClose={closeBulkProxyModal}
      title={`Apply Proxy (${connections.length} connections)`}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col">
          <button
            onClick={handleApplyOneToOne}
            disabled={bulkUpdatingProxy || activePools.length === 0}
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.04] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-text-muted text-[18px]">sync_alt</span>
            <span className="text-sm text-text-main">One-to-one (rotate)</span>
          </button>
          <button
            onClick={() => handleApplySinglePool(null)}
            disabled={bulkUpdatingProxy}
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.04] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-text-muted text-[18px]">link_off</span>
            <span className="text-sm text-text-main">None (unbind all)</span>
          </button>
          {proxyPools.map((pool) => (
            <button
              key={pool.id}
              onClick={() => handleApplySinglePool(pool.id)}
              disabled={bulkUpdatingProxy || pool.isActive !== true}
              className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.04] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-text-muted text-[18px]">lan</span>
              <span className="truncate text-sm text-text-main">{pool.name}</span>
              {pool.isActive !== true && (
                <span className="text-[10px] text-text-muted">(inactive)</span>
              )}
            </button>
          ))}
        </div>

        {bulkUpdatingProxy && <p className="text-xs text-text-muted">Applying...</p>}

        <Button onClick={closeBulkProxyModal} variant="ghost" fullWidth disabled={bulkUpdatingProxy}>
          Cancel
        </Button>
      </div>
    </Modal>
  );

  const handleTestModel = async (modelId) => {
    if (testingModelIds.has(modelId)) return;
    setTestingModelIds((prev) => new Set(prev).add(modelId));
    try {
      const res = await fetch("/api/models/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: `${providerStorageAlias}/${modelId}` }),
      });
      const data = await res.json();
      setModelTestResults((prev) => ({ ...prev, [modelId]: data.ok ? "ok" : "error" }));
      setModelsTestError(data.ok ? "" : (data.error || "Model not reachable"));
    } catch {
      setModelTestResults((prev) => ({ ...prev, [modelId]: "error" }));
      setModelsTestError("Network error");
    } finally {
      setTestingModelIds((prev) => { const n = new Set(prev); n.delete(modelId); return n; });
    }
  };

  const renderModelsSection = () => {
    if (isCompatible) {
      return (
        <CompatibleModelsSection
          providerStorageAlias={providerStorageAlias}
          providerDisplayAlias={providerDisplayAlias}
          modelAliases={modelAliases}
          customModels={customModels}
          copied={copied}
          onCopy={copy}
          onSetAlias={handleSetAlias}
          onDeleteAlias={handleDeleteAlias}
          onAddCustomModel={(modelId) => handleAddCustomModel(modelId, "llm", providerStorageAlias)}
          onAddCustomModelsBatch={(items) => handleAddCustomModelsBatch(items, providerStorageAlias)}
          onDeleteCustomModel={(modelId) => handleDeleteCustomModel(modelId, "llm", providerStorageAlias)}
          disabledModelIds={disabledModelIds}
          onEnableModel={handleEnableModel}
          onDisableModel={handleDisableModel}
          onDisableAll={handleDisableAll}
          onEnableAll={handleEnableAll}
          onDeleteAll={handleDeleteAllModels}
          onEditModel={(modelId) => setEditingModel({ id: modelId, name: modelId })}
          modelOverrides={modelOverrides}
          providerTranslateEnabled={providerTranslateEnabled}
          connections={connections}
          isAnthropic={isAnthropicCompatible}
        />
      );
    }
    // Combine hardcoded models with Kilo free models (deduplicated)
    // Exclude non-llm models (embedding, tts, etc.) — they have dedicated pages under media-providers
    const deletedSet = new Set(deletedModelIds);
    const isAllDeleted = deletedSet.has("*");
    const allModels = isAllDeleted
      ? []
      : [
          ...models,
          ...kiloFreeModels.filter((fm) => !models.some((m) => m.id === fm.id)),
        ]
          .filter((m) => { const k = getModelKind(m); return !k || k === "llm"; })
          .filter((m) => !deletedSet.has(m.id));
    const disabledSet = new Set(disabledModelIds);
    const isAllDisabled = disabledSet.has("*");
    const customModelRows = getProviderCustomModelRows({
      customModels,
      modelAliases,
      providerAlias: providerStorageAlias,
      builtInModels: models,
      type: "llm",
    });
    const getInheritedCaps = (modelId) => getCaps(`${providerStorageAlias}/${modelId}`);
    const getRowCaps = (modelId) => {
      const caps = getInheritedCaps(modelId);
      const contextWindow = modelOverrides[modelId]?.contextWindow;
      return Number.isFinite(contextWindow) ? { ...(caps || {}), contextWindow } : caps;
    };

    return (
      <div className="flex flex-wrap gap-3">
        {/* Custom models first */}
        {customModelRows.map((model) => (
          <ModelRow
            key={`${model.source}-${model.fullModel}`}
            model={{ id: model.id, name: model.name }}
            fullModel={`${providerDisplayAlias}/${model.id}`}
            alias={model.alias}
            copied={copied}
            onCopy={copy}
            onSetAlias={() => {}}
            onDeleteAlias={() => {
              if (model.source === "custom") {
                handleDeleteCustomModel(model.id, "llm", providerStorageAlias);
              } else {
                handleDeleteAlias(model.alias);
              }
            }}
            onDelete={() => {
              if (model.source === "custom") {
                handleDeleteCustomModel(model.id, "llm", providerStorageAlias);
              } else {
                handleDeleteAlias(model.alias);
              }
            }}
            testStatus={modelTestResults[model.id]}
            onTest={connections.length > 0 || isFreeNoAuth ? () => handleTestModel(model.id) : undefined}
            isTesting={testingModelIds.has(model.id)}
            isCustom
            isFree={false}
            isEnabled={!isAllDisabled && !disabledSet.has(model.id)}
            onToggle={(checked) => (checked ? handleEnableModel(model.id) : handleDisableModel(model.id))}
            caps={getRowCaps(model.id)}
            thinkingSuffix={modelOverrides[model.id]?.effort || resolveThinkingSuffix(model.id)}
            translateActive={modelOverrides[model.id]?.translateToEnglish === "on" || modelOverrides[model.id]?.translateToEnglish === true}
            onEdit={() => setEditingModel({ id: model.id, name: model.name })}
            hasOverride={!!modelOverrides[model.id]}
          />
        ))}

        {allModels.map((model) => {
          const fullModel = `${providerStorageAlias}/${model.id}`;
          const oldFormatModel = `${providerId}/${model.id}`;
          const existingAlias = Object.entries(modelAliases).find(
            ([, m]) => m === fullModel || m === oldFormatModel
          )?.[0];
          return (
            <ModelRow
              key={model.id}
              model={model}
              fullModel={`${providerDisplayAlias}/${model.id}`}
              alias={existingAlias}
              copied={copied}
              onCopy={copy}
              onSetAlias={(alias) => handleSetAlias(model.id, alias, providerStorageAlias)}
              onDeleteAlias={() => handleDeleteAlias(existingAlias)}
              onDelete={() => handleDeleteOfficialModel(model.id)}
              testStatus={modelTestResults[model.id]}
              onTest={connections.length > 0 || isFreeNoAuth ? () => handleTestModel(model.id) : undefined}
              isTesting={testingModelIds.has(model.id)}
              isFree={model.isFree}
              isEnabled={!isAllDisabled && !disabledSet.has(model.id)}
              onToggle={(checked) => (checked ? handleEnableModel(model.id) : handleDisableModel(model.id))}
              caps={getRowCaps(model.id)}
              thinkingSuffix={modelOverrides[model.id]?.effort || resolveThinkingSuffix(model.id)}
              translateActive={modelOverrides[model.id]?.translateToEnglish === "on" || modelOverrides[model.id]?.translateToEnglish === true}
              onEdit={() => setEditingModel({ id: model.id, name: model.name })}
              hasOverride={!!modelOverrides[model.id]}
            />
          );
        })}

        {allModels.length === 0 && customModelRows.length === 0 && (
          <div className="flex w-full flex-col items-center justify-center rounded-lg border border-dashed border-border p-6 text-center">
            <span className="material-symbols-outlined text-3xl text-text-muted mb-2">smart_toy</span>
            <p className="text-xs text-text-muted mb-3">No models available</p>
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" icon="download" onClick={handleFetchOfficialModels} disabled={fetchingOfficialModels}>
                {fetchingOfficialModels ? "Fetching..." : "Fetch from server"}
              </Button>
              <Button size="sm" icon="add" onClick={() => setShowAddCustomModel(true)}>
                Add Model
              </Button>
            </div>
          </div>
        )}

        {/* Add model button — inline, same style as model chips */}
        {(allModels.length > 0 || customModelRows.length > 0) && (
          <button
            onClick={() => setShowAddCustomModel(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-primary/40 px-3 py-2 text-xs text-primary transition-colors hover:border-primary hover:bg-primary/5 sm:w-auto"
          >
            <span className="material-symbols-outlined text-sm">add</span>
            Add Model
          </button>
        )}

        {/* Import Qoder models button — only show for qoder/qoder-cn provider */}
        {(providerId === "qoder" || providerId === "qoder-cn") && connections.some((conn) => conn.isActive !== false) && (
          <button
            onClick={handleImportQoderModels}
            disabled={importingQoderModels}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-blue-500/40 px-3 py-2 text-xs text-blue-600 dark:text-blue-400 transition-colors hover:border-blue-500 hover:bg-blue-500/5 sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-sm" style={importingQoderModels ? { animation: "spin 1s linear infinite" } : undefined}>
              {importingQoderModels ? "progress_activity" : "download"}
            </span>
            {importingQoderModels ? translate("Fetching...") : translate("Fetch Qoder Models")}
          </button>
        )}

        {/* Import Cline /models catalog button — only show for cline and clinepass providers */}
        {(providerId === "cline" || providerId === "clinepass") && connections.some((conn) => conn.isActive !== false) && (
          <button
            onClick={handleImportClineModels}
            disabled={importingClineModels}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-blue-500/40 px-3 py-2 text-xs text-blue-600 dark:text-blue-400 transition-colors hover:border-blue-500 hover:bg-blue-500/5 sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-sm" style={importingClineModels ? { animation: "spin 1s linear infinite" } : undefined}>
              {importingClineModels ? "progress_activity" : "download"}
            </span>
            {importingClineModels ? translate("Fetching...") : translate("Import from /models")}
          </button>
        )}

        {/* Suggested models from provider API — show only models not yet added */}
        {suggestedModels.length > 0 && (() => {
          const addedFullModels = new Set([
            ...Object.values(modelAliases),
            ...customModelRows.map((model) => model.fullModel),
          ]);
          const hardcodedIds = new Set(models.map((m) => m.id));
          const notAdded = suggestedModels.filter(
            (m) => !addedFullModels.has(`${providerStorageAlias}/${m.id}`) && !hardcodedIds.has(m.id)
          );
          if (notAdded.length === 0) return null;
          return (
            <div className="w-full mt-2">
              <p className="text-xs text-text-muted mb-2">Suggested free models (≥200k context):</p>
              <div className="flex flex-wrap gap-2">
                {notAdded.map((m) => (
                  <button
                    key={m.id}
                    onClick={async () => {
                      await handleAddCustomModel(m.id, "llm", providerStorageAlias);
                    }}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-black/10 dark:border-white/10 text-xs text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors"
                    title={`${m.name} · ${(m.contextLength / 1000).toFixed(0)}k ctx`}
                  >
                    <span className="material-symbols-outlined text-[13px]">add</span>
                    {m.id.split("/").pop()}
                  </button>
                ))}
              </div>
            </div>
          );
        })()}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
}

  if (!providerInfo) {
    return (
      <div className="text-center py-20">
        <p className="text-text-muted">Provider not found</p>
        <Link href="/dashboard/providers" className="text-primary mt-4 inline-block">
          Back to Providers
        </Link>
      </div>
    );
  }

  // Determine icon path: OpenAI Compatible providers use specialized icons
  const getHeaderIconPath = () => {
    if (isOpenAICompatible && providerInfo.apiType) {
      return providerInfo.apiType === "responses" ? "/providers/oai-r.png" : "/providers/oai-cc.png";
    }
    if (isAnthropicCompatible) {
      return "/providers/anthropic-m.png";
    }
    return getProviderIconSrc(providerInfo.id);
  };

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:gap-8 sm:px-0">
      {/* Header */}
      <div className="min-w-0">
        <Link
          href="/dashboard/providers"
          className="inline-flex items-center gap-1 text-sm text-text-muted hover:text-primary transition-colors mb-4"
        >
          <span className="material-symbols-outlined text-lg">arrow_back</span>
          Back to Providers
        </Link>
        <div className="flex min-w-0 items-center gap-3 sm:gap-4">
          <div
            className="flex size-12 shrink-0 items-center justify-center rounded-lg"
            style={{ backgroundColor: `${providerInfo.color}15` }}
          >
            {headerImgError || !getHeaderIconPath() ? (
              <span className="text-sm font-bold" style={{ color: providerInfo.color }}>
                {providerInfo.textIcon || providerInfo.id.slice(0, 2).toUpperCase()}
              </span>
            ) : (
              <Image
                src={getHeaderIconPath()}
                alt={providerInfo.name}
                width={48}
                height={48}
                className="max-h-12 max-w-12 rounded-lg object-contain"
                sizes="48px"
                onError={() => {
                  markProviderIconMissing(providerInfo.id);
                  setHeaderImgError(true);
                }}
              loading="lazy"
              decoding="async"
              />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="truncate text-2xl font-semibold tracking-tight sm:text-3xl">{providerInfo.name}</h1>
              {(providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website) && (
                <a
                  href={providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-primary hover:underline inline-flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-sm">open_in_new</span>
                  {providerInfo.notice?.apiKeyUrl ? "Get API Key" : "Sign up / Learn more"}
                </a>
              )}
            </div>
            <p className="text-text-muted">
              {connections.length} connection{connections.length === 1 ? "" : "s"}
            </p>
          </div>
        </div>
      </div>

      {providerInfo.deprecated && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-yellow-500/10 border border-yellow-500/30">
          <span className="material-symbols-outlined text-[16px] text-yellow-500 mt-0.5 shrink-0">warning</span>
          <p className="text-xs text-red-600 dark:text-yellow-400 leading-relaxed">{providerInfo.deprecationNotice}</p>
        </div>
      )}

      {providerInfo.notice?.text && !providerInfo.deprecated && (
        <div className="flex flex-col gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 sm:flex-row sm:items-center">
          <span className="material-symbols-outlined text-[16px] text-blue-500 shrink-0">info</span>
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-blue-600 dark:text-blue-400">{providerInfo.notice.text}</p>
          {providerInfo.notice.apiKeyUrl && (
            <a
              href={providerInfo.notice.apiKeyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex justify-center rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 sm:py-0.5"
            >
              Get API Key →
            </a>
          )}
        </div>
      )}

      {isCompatible && providerNode && (
        <Card>
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">{isAnthropicCompatible ? "Anthropic Compatible Details" : "OpenAI Compatible Details"}</h2>
              <p className="break-all text-sm text-text-muted">
                {isAnthropicCompatible ? "Messages API" : (providerNode.apiType === "responses" ? "Responses API" : "Chat Completions")} · {(providerNode.baseUrl || "").replace(/\/$/, "")}/
                {isAnthropicCompatible ? "messages" : (providerNode.apiType === "responses" ? "responses" : "chat/completions")}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
              <Button
                size="sm"
                icon="add"
                onClick={() => {
                  setAddConnectionError("");
                  setShowAddApiKeyModal(true);
                }}
                className="w-full sm:w-auto"
              >
                Add API Key
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="edit"
                onClick={() => setShowEditNodeModal(true)}
                className="w-full sm:w-auto"
              >
                Edit
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="delete"
                onClick={async () => {
                  setConfirmState({
                    title: "Delete Compatible Node",
                    message: `Delete this ${isAnthropicCompatible ? "Anthropic" : "OpenAI"} Compatible node?`,
                    onConfirm: async () => {
                      setConfirmState(null);
                      try {
                        const res = await fetch(`/api/provider-nodes/${providerId}`, { method: "DELETE" });
                        if (res.ok) {
                          setCached("/api/provider-nodes", (prev) =>
                            prev?.nodes ? { ...prev, nodes: prev.nodes.filter((n) => n.id !== providerId) } : prev
                          );
                          setCached("/api/providers", (prev) =>
                            prev?.connections ? { ...prev, connections: prev.connections.filter((c) => c.provider !== providerId) } : prev
                          );
                          router.push("/dashboard/providers");
                        }
                      } catch (error) {
                        console.log("Error deleting provider node:", error);
                      }
                    }
                  });
                }}
                className="w-full sm:w-auto"
              >
                Delete
              </Button>
            </div>
          </div>

          <div className="mt-3 flex items-start sm:items-center justify-between gap-4 border-t border-border/50 pt-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[16px] text-indigo-500">translate</span>
                <p className="text-sm font-medium text-text-main">Translate User Messages to English</p>
              </div>
              <p className="mt-0.5 text-xs text-text-muted">
                Translates non-English user prompts to English for all models in this custom provider (30-day cached for prompt-cache hits; per-model overrides take priority).{" "}
                <Link href="/dashboard/profile" className="text-primary hover:underline">
                  Translator settings
                </Link>
              </p>
            </div>
            <Toggle
              checked={providerTranslateEnabled}
              onChange={async (checked) => {
                const prevEnabled = providerTranslateEnabled;
                const currentSettings = useSettingsStore.getState().settings || {};
                const currentTr = currentSettings.userMessageTranslation || {};
                const nextProviderMap = { ...(currentTr.providerEnabled || {}) };
                if (checked) nextProviderMap[providerId] = true;
                else delete nextProviderMap[providerId];

                setProviderTranslateEnabled(checked);
                const prevStore = useSettingsStore.getState().setLocalSettings({
                  userMessageTranslation: {
                    ...currentTr,
                    providerEnabled: nextProviderMap,
                  },
                });
                try {
                  const updated = await useSettingsStore.getState().patchSettings({
                    userMessageTranslation: {
                      ...currentTr,
                      providerEnabled: nextProviderMap,
                    },
                  });
                  if (!updated) throw new Error(translate("Failed to update provider translation toggle"));
                } catch (err) {
                  setProviderTranslateEnabled(prevEnabled);
                  if (prevStore) useSettingsStore.getState().setLocalSettings(prevStore);
                  notify.error(err?.message || translate("Failed to update provider translation toggle"));
                }
              }}
            />
          </div>
        </Card>
      )}

      {/* Connections */}
      {isFreeNoAuth ? (
        <NoAuthProxyCard providerId={providerId} />
      ) : (
        <Card>
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-lg font-semibold">Connections</h2>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2">
              {connections.length > 0 && proxyPools.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon="lan"
                  onClick={() => setShowBulkProxyModal(true)}
                >
                  Apply Proxy
                </Button>
              )}
              {connections.length > 0 && (
                <>
                  {effectiveSelectedIds.length > 0 && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="delete"
                      onClick={handleBulkDelete}
                      style={{ color: "var(--color-danger)" }}
                    >
                      Delete Selected ({effectiveSelectedIds.length})
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="sync"
                    onClick={handleRunOneByOneTest}
                    disabled={oneByOneRunning}
                  >
                    {oneByOneRunning ? "Testing One-by-One..." : "Test One-by-One"}
                  </Button>
                  {oneByOneRunning && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="stop"
                      onClick={handleStopOneByOneTest}
                      disabled={oneByOneStopping}
                    >
                      {oneByOneStopping ? "Stopping..." : "Stop"}
                    </Button>
                  )}
                </>
              )}
              {/* Round Robin toggle */}
              <div className="flex h-9 flex-wrap items-center gap-2">
                <span className="text-[11px] text-text-muted font-medium">Round Robin</span>
                <Toggle
                  checked={providerStrategy === "round-robin"}
                  onChange={handleRoundRobinToggle}
                />
                {providerStrategy === "round-robin" && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-text-muted">Sticky:</span>
                    <input
                      type="number"
                      min={1}
                      value={providerStickyLimit}
                      onChange={(e) => handleStickyLimitChange(e.target.value)}
                      placeholder="1"
                      className="h-8 w-14 rounded-full px-3 text-xs text-text-main lg-inset focus:outline-none focus:border-brand-500/40"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>

          {connections.length === 0 ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3">
                <div className={`inline-flex items-center justify-center w-9 h-9 rounded-full ${isFreeNoAuth ? "bg-emerald-500/10 text-emerald-500" : "bg-primary/10 text-primary"} shrink-0`}>
                  <span className="material-symbols-outlined text-[18px]">{isFreeNoAuth ? "public" : isOAuth ? "lock" : "key"}</span>
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-text-main">
                    {isFreeNoAuth ? "Free public provider — No connection required" : "No connections yet"}
                  </p>
                  {isFreeNoAuth ? (
                    <p className="text-xs text-text-muted">
                      Requests route directly to the official free API without credentials.
                    </p>
                  ) : hasDualAuthModes ? (
                    <p className="text-xs text-text-muted">
                      Choose {oauthConnectionLabel} or {apiKeyConnectionLabel}.
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="flex gap-2">
                {hasDualAuthModes ? (
                  <>
                    <Button size="sm" icon="lock" variant="secondary" onClick={triggerOAuthConnection}>
                      {oauthConnectionLabel}
                    </Button>
                    <Button size="sm" icon="key" onClick={triggerApiKeyConnection}>
                      {apiKeyConnectionLabel}
                    </Button>
                  </>
                ) : (
                  <>
                    {!isCompatible && WEB_LOGIN_PROVIDERS.has(providerId) && (
                      <WebLoginButton providerId={providerId} onConnected={fetchConnections} />
                    )}
                    {!isCompatible && MCODE_LEASE_PROVIDERS.has(providerId) && (
                      <MinimaxLeaseButton providerId={providerId} onConnected={fetchConnections} />
                    )}
                    {!isCompatible && providerId === "iflow" && (
                      <Button size="sm" icon="cookie" variant="secondary" onClick={() => setShowIFlowCookieModal(true)}>
                        Cookie
                      </Button>
                    )}
                    {providerId === "codex" && (
                      <Button size="sm" icon="playlist_add" variant="secondary" onClick={() => setShowBulkImportCodex(true)}>
                        {translate("Bulk Add")}
                      </Button>
                    )}
                    {providerId === "grok-cli" && (
                      <Button size="sm" icon="playlist_add" variant="secondary" onClick={() => setShowBulkImportGrokCli(true)}>
                        {translate("Bulk Add")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      icon="add"
                      onClick={triggerAddConnection}
                    >
                      {isCompatible ? "Add API Key" : (providerId === "iflow" ? "OAuth" : "Add Connection")}
                    </Button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              {oneByOneSummary && (
                <div className="mb-4 rounded-lg border border-black/10 bg-black/[0.02] px-3 py-2 text-xs text-text-muted dark:border-white/10 dark:bg-white/[0.03]">
                  <div className="flex flex-wrap items-center gap-3">
                    <span>Total: {oneByOneSummary.total}</span>
                    <span>Completed: {oneByOneSummary.completed}</span>
                    <span>Passed: {oneByOneSummary.passed}</span>
                    <span>Failed: {oneByOneSummary.failed}</span>
                    {oneByOneSummary.stopped && (
                      <span className="text-amber-600 dark:text-amber-400">Stopped</span>
                    )}
                    {oneByOneRunning && oneByOneCurrentConnectionId && (
                      <span>Running: {connections.find((conn) => conn.id === oneByOneCurrentConnectionId)?.name || oneByOneCurrentConnectionId}</span>
                    )}
                  </div>
                </div>
              )}
              {connections.length > 0 && (
                <div className="mb-3 flex items-center gap-2 border-b border-black/[0.03] pb-2 dark:border-white/[0.03]">
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-text-muted hover:text-primary">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAllConnections}
                      className="h-3.5 w-3.5 rounded border-gray-300 text-primary focus:ring-primary"
                    />
                    Select All
                  </label>
                </div>
              )}
              {connectionsList}
              {!isCompatible && (
                <div className="mt-4 grid grid-cols-1 gap-2 sm:flex">
                  {WEB_LOGIN_PROVIDERS.has(providerId) && (
                    <WebLoginButton providerId={providerId} onConnected={fetchConnections} />
                  )}
                  {MCODE_LEASE_PROVIDERS.has(providerId) && (
                    <MinimaxLeaseButton providerId={providerId} onConnected={fetchConnections} />
                  )}
                  {providerId === "iflow" && (
                    <Button
                      size="sm"
                      icon="cookie"
                      variant="secondary"
                      onClick={() => setShowIFlowCookieModal(true)}
                      title="Add connection using browser cookie"
                      className="w-full sm:w-auto"
                    >
                      Cookie
                    </Button>
                  )}
                  {providerId === "codex" && (
                    <Button
                      size="sm"
                      icon="playlist_add"
                      variant="secondary"
                      onClick={() => setShowBulkImportCodex(true)}
                      title={translate("Bulk import codex accounts from JSON")}
                      className="w-full sm:w-auto"
                    >
                      {translate("Bulk Add")}
                    </Button>
                  )}
                  {providerId === "grok-cli" && (
                    <Button
                      size="sm"
                      icon="playlist_add"
                      variant="secondary"
                      onClick={() => setShowBulkImportGrokCli(true)}
                      title={translate("Bulk import Grok CLI accounts from JSON")}
                      className="w-full sm:w-auto"
                    >
                      {translate("Bulk Add")}
                    </Button>
                  )}
                  {hasDualAuthModes ? (
                    <>
                      <Button
                        size="sm"
                        icon="lock"
                        variant="secondary"
                        onClick={triggerOAuthConnection}
                        className="w-full sm:w-auto"
                      >
                        {oauthConnectionLabel}
                      </Button>
                      <Button
                        size="sm"
                        icon="key"
                        onClick={triggerApiKeyConnection}
                        className="w-full sm:w-auto"
                      >
                        {apiKeyConnectionLabel}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      icon="add"
                      onClick={triggerAddConnection}
                      className="w-full sm:w-auto"
                    >
                      Add
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </Card>
      )}

      {/* Per-provider user overrides (custom headers / connect timeout) */}
      <CustomConfigCard providerId={providerId} />

      {/* Models */}
      <Card>
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <h2 className="flex h-9 items-center text-lg font-semibold">
              {"Available Models"}
            </h2>
            {providerThinkingLevels && (
              <div className="relative">
                <select
                  value={thinkingMode}
                  onChange={(e) => handleThinkingModeChange(e.target.value)}
                  title="Appends (level) suffix to copied model names"
                  className="h-9 cursor-pointer appearance-none rounded-[14px] lg-inset pl-3 pr-8 text-sm text-text-main focus:outline-none"
                >
                  {providerThinkingLevels.map((opt) => (
                    <option key={opt} value={opt}>{`Thinking: ${opt.charAt(0).toUpperCase() + opt.slice(1)}`}</option>
                  ))}
                </select>
                <span
                  aria-hidden="true"
                  className="material-symbols-outlined pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[18px] text-text-muted"
                >
                  expand_more
                </span>
              </div>
            )}
          </div>
          {!isCompatible && (() => {
            const deletedSet = new Set(deletedModelIds);
            const isAllDeleted = deletedSet.has("*");
            const visibleOfficial = isAllDeleted
              ? []
              : [
                  ...models,
                  ...kiloFreeModels.filter((fm) => !models.some((m) => m.id === fm.id)),
                ]
                  .filter((m) => { const k = getModelKind(m); return !k || k === "llm"; })
                  .filter((m) => !deletedSet.has(m.id));
            const customModelRows = getProviderCustomModelRows({
              customModels,
              modelAliases,
              providerAlias: providerStorageAlias,
              builtInModels: models,
              type: "llm",
            });
            const totalVisible = [...customModelRows, ...visibleOfficial];
            const allIds = totalVisible.map((m) => m.id);
            const visibleActiveIds = disabledModelIds.includes("*")
              ? []
              : allIds.filter((id) => !disabledModelIds.includes(id));
            return (
              <div className="flex items-center gap-2 flex-wrap">
                {catalogId && (
                  <>
                    {lastModelSync && (
                      <span className="text-xs text-text-muted">
                        {translate("Last sync")} {new Date(lastModelSync).toLocaleString()}
                      </span>
                    )}
                    <Button size="sm" variant="secondary" icon="refresh" disabled={refreshingModels} onClick={() => loadCatalog(true)}>
                      {refreshingModels ? translate("Syncing...") : translate("Refresh")}
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  icon="download"
                  onClick={handleFetchOfficialModels}
                  disabled={fetchingOfficialModels}
                  title="Fetch models from official server"
                >
                  {fetchingOfficialModels ? "Fetching..." : "Fetch"}
                </Button>
                {disabledModelIds.length > 0 && (
                  <Button size="sm" variant="secondary" icon="restart_alt" onClick={handleEnableAll}>
                    Active All
                  </Button>
                )}
                {visibleActiveIds.length > 0 && (
                  <Button size="sm" variant="secondary" icon="block" onClick={() => handleDisableAll(visibleActiveIds)}>
                    Disable All
                  </Button>
                )}
                {totalVisible.length > 0 && (
                  <Button
                    size="sm"
                    variant="danger"
                    icon="delete"
                    onClick={() => handleDeleteAllModels(totalVisible)}
                  >
                    Delete All
                  </Button>
                )}
              </div>
            );
          })()}
        </div>
        {!!modelsTestError && (
          <div className="mb-3">
            <p className="text-xs text-red-500 break-words">{modelsTestError}</p>
            {/RegionError|hosted in China|regionNotAllowed/i.test(modelsTestError) && (() => {
              const str = typeof modelsTestError === "string" ? modelsTestError : JSON.stringify(modelsTestError);
              const linkMatch = str.match(/https:\/\/opencode\.ai\/workspace\/[^\s"')]+/);
              const wrkMatch = str.match(/wrk_[0-9A-Za-z]+/);
              const targetUrl = linkMatch
                ? (linkMatch[0].endsWith("/go") ? linkMatch[0] : `${linkMatch[0]}/go`)
                : wrkMatch
                  ? `https://opencode.ai/workspace/${wrkMatch[0]}/go`
                  : "https://opencode.ai";

              return (
                <div className="mt-1.5">
                  <a
                    href={targetUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600 hover:bg-amber-500/20 dark:text-amber-400 transition-colors"
                  >
                    <span>Allow China-hosted models</span>
                    <span className="material-symbols-outlined text-[13px]">open_in_new</span>
                  </a>
                </div>
              );
            })()}
          </div>
        )}
        {!!liveModelsError && (
          <p className="text-xs text-red-500 mb-3 break-words">{liveModelsError}</p>
        )}
        {renderModelsSection()}
      </Card>

      {bulkActionModal}

      {/* Modals */}
      {providerId === "kiro" ? (
        <KiroOAuthWrapper
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "cursor" ? (
        <CursorAuthModal
          isOpen={showOAuthModal}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "zed" ? (
        <ZedAuthModal
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "gitlab" ? (
        <GitLabAuthModal
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : (
        <OAuthModal
          isOpen={showOAuthModal}
          provider={providerId}
          providerInfo={providerInfo}
          reconnectConnectionId={reconnectConnectionId}
          onSuccess={handleOAuthSuccess}
          onClose={closeOAuthModal}
        />
      )}

      {/* Xiaomi Desktop: auto-import local credentials modal */}
      <XiaomiMimoAuthModal
        isOpen={showXiaomiMimoModal}
        onSuccess={handleOAuthSuccess}
        onClose={() => setShowXiaomiMimoModal(false)}
      />
      {providerId === "iflow" && (
        <IFlowCookieModal
          isOpen={showIFlowCookieModal}
          onSuccess={handleIFlowCookieSuccess}
          onClose={() => setShowIFlowCookieModal(false)}
        />
      )}
      <AddApiKeyModal
        isOpen={showAddApiKeyModal}
        provider={providerId}
        providerName={providerInfo.name}
        isCompatible={isCompatible}
        isAnthropic={isAnthropicCompatible}
        authType={providerInfo?.authType}
        authHint={providerInfo?.authHint}
        website={providerInfo?.website}
        proxyPools={proxyPools}
        error={addConnectionError}
        existingNames={connections.map((c) => c.name).filter(Boolean)}
        onSave={handleSaveApiKey}
        onBulkDone={fetchConnections}
        onClose={() => {
          setAddConnectionError("");
          setShowAddApiKeyModal(false);
        }}
      />
      <EditConnectionModal
        isOpen={showEditModal}
        connection={selectedConnection}
        proxyPools={proxyPools}
        isLocalhost={isLocalhost}
        onSave={handleUpdateConnection}
        onReconnect={supportsReconnect ? handleReconnect : undefined}
        onClose={() => setShowEditModal(false)}
      />
      <ConnectionJsonModal
        isOpen={!!jsonModalConnection}
        connection={jsonModalConnection}
        onClose={() => setJsonModalConnection(null)}
      />
      {isCompatible && (
        <EditCompatibleNodeModal
          isOpen={showEditNodeModal}
          node={providerNode}
          onSave={handleUpdateNode}
          onClose={() => setShowEditNodeModal(false)}
          isAnthropic={isAnthropicCompatible}
        />
      )}
      {!isCompatible && (
        <AddCustomModelModal
          isOpen={showAddCustomModel}
          providerAlias={providerStorageAlias}
          providerDisplayAlias={providerDisplayAlias}
          onSave={async (modelId, type, caps, transport) => {
            await handleAddCustomModel(modelId, type, providerStorageAlias, caps, transport);
            setShowAddCustomModel(false);
          }}
          onClose={() => setShowAddCustomModel(false)}
        />
      )}

      <EditModelModal
        key={editingModel ? `edit-model-${editingModel.id}` : "edit-model-closed"}
        isOpen={!!editingModel}
        onClose={() => setEditingModel(null)}
        model={editingModel}
        connections={connections}
        override={editingModel ? modelOverrides[editingModel.id] : null}
        defaultContextWindow={editingModel ? (getCaps(`${providerStorageAlias}/${editingModel.id}`)?.defaultContextWindow ?? getCaps(`${providerStorageAlias}/${editingModel.id}`)?.contextWindow) : undefined}
        thinkingLevels={editingModel ? getThinkingLevels(providerId, editingModel.id) : null}
        isCustomProvider={isCompatible}
        providerTranslateEnabled={isCompatible && providerTranslateEnabled}
        onSave={handleSaveModelOverride}
      />

      {providerId === "codex" && (
        <BulkImportCodexModal
          isOpen={showBulkImportCodex}
          onClose={() => setShowBulkImportCodex(false)}
          onSuccess={fetchConnections}
        />
      )}

      {providerId === "grok-cli" && (
        <BulkImportGrokCliModal
          isOpen={showBulkImportGrokCli}
          onClose={() => setShowBulkImportGrokCli(false)}
          onSuccess={fetchConnections}
        />
      )}

      {scheduleConnection && (
        <AutoPingScheduleModal
          isOpen={!!scheduleConnection}
          onClose={() => setScheduleConnection(null)}
          connection={scheduleConnection}
          reactive={autoPing.connections[scheduleConnection.id] === true}
          schedule={autoPing.schedules?.[scheduleConnection.id] || null}
          onSave={(result) => handleSaveAutoPing(scheduleConnection.id, result)}
        />
      )}

      {/* AG Risk Confirmation Modal */}
      <ConfirmModal
        isOpen={showAgRiskModal}
        onClose={() => setShowAgRiskModal(false)}
        onConfirm={handleAgRiskConfirm}
        title="Risk Notice"
        message={providerInfo?.deprecationNotice}
        confirmText="I Understand, Continue"
        cancelText="Cancel"
        variant="danger"
      />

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
