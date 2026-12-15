"use client";

import { memo, useState, useEffect, useRef, useMemo, useCallback } from "react";
import PropTypes from "prop-types";
import {
  DndContext,
  DragOverlay,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Card,
  CardSkeleton,
  Badge,
  Button,
  Toggle,
  Modal,
} from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import {
  FREE_PROVIDERS,
  FREE_TIER_PROVIDERS,
  OAUTH_PROVIDERS,
  APIKEY_PROVIDERS,
  WEB_COOKIE_PROVIDERS,
  OPENAI_COMPATIBLE_PREFIX,
  ANTHROPIC_COMPATIBLE_PREFIX,
} from "@/shared/constants/providers";
import Link from "next/link";
import { getErrorCode, getRelativeTime } from "@/shared/utils";
import { useNotificationStore } from "@/store/notificationStore";
import { useHeaderSearchStore } from "@/store/headerSearchStore";
import { useHeaderFilterStore } from "@/store/headerFilterStore";
import { getCached, setCached, fetchJsonCached, prefetchUrls } from "@/shared/utils/clientCache";
import AddCompatibleModal from "./components/AddCompatibleModal";
import {
  STATUS_FILTER_OPTIONS,
  isCustomProviderNode,
  mapCustomProviderNode,
  matchesStatusFilter,
  reorderCustomProviderNodes,
  sortProviderNodesByOrder,
} from "./utils";

function getStatusDisplay(connected, error, errorCode) {
  const parts = [];
  if (connected > 0) {
    parts.push(
      <Badge key="connected" variant="success" size="sm" dot>
        {connected} Connected
      </Badge>,
    );
  }
  if (error > 0) {
    const errText = errorCode
      ? `${error} Error (${errorCode})`
      : `${error} Error`;
    parts.push(
      <Badge key="error" variant="error" size="sm" dot>
        {errText}
      </Badge>,
    );
  }
  if (parts.length === 0) {
    return <span className="text-text-muted">No connections</span>;
  }
  return parts;
}

function getConnectionErrorTag(connection) {
  if (!connection) return null;

  const explicitType = connection.lastErrorType;
  if (explicitType === "runtime_error") return "RUNTIME";
  if (
    explicitType === "upstream_auth_error" ||
    explicitType === "auth_missing" ||
    explicitType === "token_refresh_failed" ||
    explicitType === "token_expired"
  )
    return "AUTH";
  if (explicitType === "upstream_rate_limited") return "429";
  if (explicitType === "upstream_unavailable") return "5XX";
  if (explicitType === "network_error") return "NET";

  const numericCode = Number(connection.errorCode);
  if (Number.isFinite(numericCode) && numericCode >= 400)
    return String(numericCode);

  const fromMessage = getErrorCode(connection.lastError);
  if (fromMessage === "401" || fromMessage === "403") return "AUTH";
  if (fromMessage && fromMessage !== "ERR") return fromMessage;

  const msg = (connection.lastError || "").toLowerCase();
  if (
    msg.includes("runtime") ||
    msg.includes("not runnable") ||
    msg.includes("not installed")
  )
    return "RUNTIME";
  if (
    msg.includes("invalid api key") ||
    msg.includes("token invalid") ||
    msg.includes("revoked") ||
    msg.includes("unauthorized")
  )
    return "AUTH";

  return "ERR";
}

const APIKEY_INITIAL_VISIBLE = 20;
const EMPTY_STATS = Object.freeze({
  connected: 0,
  error: 0,
  total: 0,
  errorCode: null,
  errorTime: null,
  allDisabled: false,
});
const AUTH_MODES_TO_PRECOMPUTE = [
  "apikey",
  "oauth",
  "cookie",
  ["oauth", "apikey", "api_key"],
];
const DETAIL_PREFETCH_URLS = [
  "/api/models/custom",
  "/api/models/alias",
  "/api/proxy-pools?isActive=true",
];

function prefetchProviderDetail() {
  prefetchUrls(DETAIL_PREFETCH_URLS);
}

// Dual-auth providers (oauth + apikey) store API keys as authType "apikey"
// (and sometimes "api_key"). Card stats must count both so totals match detail.
// kiro has no authModes in registry but accepts both (headless uses "api_key").
function dualAuthTypes(info, key) {
  if (key === "kiro") return ["oauth", "apikey", "api_key"];
  const modes = info?.authModes;
  if (!Array.isArray(modes)) {
    return key in FREE_TIER_PROVIDERS || key in APIKEY_PROVIDERS
      ? ["oauth", "apikey", "api_key"]
      : "oauth";
  }
  if (!modes.includes("apikey")) return "oauth";
  return ["oauth", "apikey", "api_key"];
}

function getEffectiveStatus(conn) {
  let isCooldown = false;
  for (const [k, v] of Object.entries(conn)) {
    if (k.startsWith("modelLock_") && v && new Date(v).getTime() > Date.now()) {
      isCooldown = true;
      break;
    }
  }
  return conn.testStatus === "unavailable" && !isCooldown
    ? "active"
    : conn.testStatus;
}

function computeStatsForConnections(allProviderConnections, authType) {
  const authTypes = Array.isArray(authType) ? authType : [authType];
  const providerConnections = allProviderConnections.filter((c) =>
    authTypes.includes(c.authType),
  );

  let connected = 0;
  let error = 0;
  let allDisabled = true;
  let latestError = null;
  let latestErrorTime = -Infinity;

  for (let i = 0; i < providerConnections.length; i++) {
    const c = providerConnections[i];
    if (c.isActive !== false) allDisabled = false;
    const status = getEffectiveStatus(c);
    if (status === "active" || status === "success") {
      connected += 1;
    } else if (
      status === "error" ||
      status === "expired" ||
      status === "unavailable"
    ) {
      error += 1;
      const ts = new Date(c.lastErrorAt || 0).getTime();
      if (ts > latestErrorTime || !latestError) {
        latestErrorTime = ts;
        latestError = c;
      }
    }
  }

  const total = providerConnections.length;
  return {
    connected,
    error,
    total,
    errorCode: latestError ? getConnectionErrorTag(latestError) : null,
    errorTime: latestError?.lastErrorAt
      ? getRelativeTime(latestError.lastErrorAt)
      : null,
    allDisabled: total > 0 && allDisabled,
  };
}

export default function ProvidersPage() {
  const cachedProviders = getCached("/api/providers");
  const cachedNodes = getCached("/api/provider-nodes");
  const [connections, setConnections] = useState(() => cachedProviders?.connections || []);
  const [providerNodes, setProviderNodes] = useState(() => cachedNodes?.nodes || []);
  const [loading, setLoading] = useState(() => !(cachedProviders && cachedNodes));
  const [showAllApikey, setShowAllApikey] = useState(false);
  const [showAddCompatibleModal, setShowAddCompatibleModal] = useState(false);
  const [showAddAnthropicCompatibleModal, setShowAddAnthropicCompatibleModal] =
    useState(false);
  const [testingMode, setTestingMode] = useState(null);
  const [testResults, setTestResults] = useState(null);
  const statusFilter = useHeaderFilterStore((s) => s.value);
  const registerFilter = useHeaderFilterStore((s) => s.register);
  const unregisterFilter = useHeaderFilterStore((s) => s.unregister);
  const [activeCustomId, setActiveCustomId] = useState(null);
  const suppressCardClickRef = useRef(false);
  const reorderSeqRef = useRef(0);
  const notify = useNotificationStore();
  const searchQuery = useHeaderSearchStore((s) => s.query);
  const registerSearch = useHeaderSearchStore((s) => s.register);
  const unregisterSearch = useHeaderSearchStore((s) => s.unregister);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useEffect(() => {
    registerSearch("Search providers...");
    return () => unregisterSearch();
  }, [registerSearch, unregisterSearch]);

  useEffect(() => {
    registerFilter(STATUS_FILTER_OPTIONS, "all");
    return () => unregisterFilter();
  }, [registerFilter, unregisterFilter]);

  const matchSearch = useCallback((name) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    if (!name) return false;
    return name.toLowerCase().includes(q);
  }, [searchQuery]);

  // O(1) connection grouping & immutable precomputed stats per (providerId, authKey)
  const providerStatsMap = useMemo(() => {
    const byProvider = new Map();
    for (let i = 0; i < connections.length; i++) {
      const c = connections[i];
      let list = byProvider.get(c.provider);
      if (!list) {
        list = [];
        byProvider.set(c.provider, list);
      }
      list.push(c);
    }

    const statsMap = new Map();
    byProvider.forEach((conns, pid) => {
      for (let i = 0; i < AUTH_MODES_TO_PRECOMPUTE.length; i++) {
        const authMode = AUTH_MODES_TO_PRECOMPUTE[i];
        const key = Array.isArray(authMode) ? `${pid}::${authMode.join(",")}` : `${pid}::${authMode}`;
        statsMap.set(key, computeStatsForConnections(conns, authMode));
      }
    });
    return statsMap;
  }, [connections]);

  const getProviderStats = useCallback((providerId, authType) => {
    const key = Array.isArray(authType) ? `${providerId}::${authType.join(",")}` : `${providerId}::${authType}`;
    return providerStatsMap.get(key) || EMPTY_STATS;
  }, [providerStatsMap]);

  const sortByPriority = useCallback((entries, authType) =>
    [...entries].sort(([ka, a], [kb, b]) => {
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;
      const sa = getProviderStats(ka, authType);
      const sb = getProviderStats(kb, authType);
      const ca = sa.connected > 0 ? 1 : 0;
      const cb = sb.connected > 0 ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return (a.name || "").localeCompare(b.name || "");
    }), [getProviderStats]);

  useEffect(() => {
    let mounted = true;
    const fetchData = async () => {
      try {
        const [connectionsData, nodesData] = await Promise.all([
          fetchJsonCached("/api/providers", { force: true }).catch(() => null),
          fetchJsonCached("/api/provider-nodes", { force: true, fetchOptions: { cache: "no-store" } }).catch(() => null),
        ]);
        if (!mounted) return;
        if (connectionsData) setConnections(connectionsData.connections || []);
        if (nodesData) setProviderNodes(nodesData.nodes || []);
      } catch (error) {
        console.log("Error fetching data:", error);
      } finally {
        if (mounted) setLoading(false);
      }
    };
    fetchData();
    return () => { mounted = false; };
  }, []);

  const connectionsRef = useRef(connections);
  useEffect(() => {
    connectionsRef.current = connections;
  }, [connections]);

  const matchStatus = useCallback((stats, isNoAuth) =>
    matchesStatusFilter(statusFilter, stats, isNoAuth), [statusFilter]);

  // Toggle all connections for a provider on/off. authType may be a single
  // string or an array (kiro counts oauth + api_key/apikey together).
  const handleToggleProvider = useCallback(async (providerId, authType, newActive) => {
    const authTypes = Array.isArray(authType) ? authType : [authType];
    const matches = (c) =>
      c.provider === providerId && authTypes.includes(c.authType);
    const prevConns = connectionsRef.current;
    const providerConns = prevConns.filter(matches);
    const nextConns = prevConns.map((c) => (matches(c) ? { ...c, isActive: newActive } : c));
    setConnections(nextConns);
    setCached("/api/providers", (prev) => (prev ? { ...prev, connections: nextConns } : { connections: nextConns }));

    const results = await Promise.allSettled(
      providerConns.map((c) =>
        fetch(`/api/providers/${c.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive: newActive }),
        })
      ),
    );
    const anyFailed = results.some((r) => r.status !== "fulfilled" || !r.value?.ok);
    if (anyFailed) {
      setConnections(prevConns);
      setCached("/api/providers", (prev) => (prev ? { ...prev, connections: prevConns } : { connections: prevConns }));
      notify.error("Failed to update provider state");
    }
  }, [notify]);

  const handleBatchTest = async (mode, providerId = null) => {
    if (testingMode) return;
    setTestingMode(mode === "provider" ? providerId : mode);
    setTestResults(null);
    try {
      const res = await fetch("/api/providers/test-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, providerId }),
      });
      const data = await res.json();
      setTestResults(data);
      if (data.summary) {
        const { passed, failed, total } = data.summary;
        if (failed === 0) notify.success(`All ${total} tests passed`);
        else notify.warning(`${passed}/${total} passed, ${failed} failed`);
      }
    } catch (error) {
      setTestResults({ error: "Test request failed" });
      notify.error("Provider test failed");
    } finally {
      setTestingMode(null);
    }
  };

  const customProviders = useMemo(() =>
    sortProviderNodesByOrder(providerNodes)
      .filter(isCustomProviderNode)
      .map(mapCustomProviderNode)
      .filter(
        (p) => matchSearch(p.name) && matchStatus(getProviderStats(p.id, "apikey")),
      ), [providerNodes, matchSearch, matchStatus, getProviderStats]);

  const activeCustomProvider = activeCustomId
    ? customProviders.find((p) => p.id === activeCustomId) || null
    : null;

  const handleCustomDragStart = (event) => {
    suppressCardClickRef.current = true;
    setActiveCustomId(event.active?.id ?? null);
  };

  const clearDragSuppression = () => {
    setActiveCustomId(null);
    setTimeout(() => {
      suppressCardClickRef.current = false;
    }, 0);
  };

  const handleCustomDragEnd = async (event) => {
    const { active, over } = event;
    clearDragSuppression();
    if (!over || active.id === over.id) return;

    const previousNodes = providerNodes;
    const nextNodes = reorderCustomProviderNodes(previousNodes, active.id, over.id);
    if (nextNodes === previousNodes) return;

    setProviderNodes(nextNodes);
    setCached("/api/provider-nodes", (prev) => (prev ? { ...prev, nodes: nextNodes } : { nodes: nextNodes }));
    const orderedIds = nextNodes.filter(isCustomProviderNode).map((n) => n.id);
    const seq = ++reorderSeqRef.current;

    try {
      const res = await fetch("/api/provider-nodes/reorder", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderedIds }),
      });
      if (!res.ok) throw new Error("Failed to reorder custom providers");
      const data = await res.json().catch(() => null);
      if (seq === reorderSeqRef.current && Array.isArray(data?.nodes)) {
        setProviderNodes(data.nodes);
        setCached("/api/provider-nodes", (prev) => (prev ? { ...prev, nodes: data.nodes } : { nodes: data.nodes }));
      }
    } catch (error) {
      console.error("Error reordering custom providers:", error);
      if (seq === reorderSeqRef.current) {
        setProviderNodes(previousNodes);
        setCached("/api/provider-nodes", (prev) => (prev ? { ...prev, nodes: previousNodes } : { nodes: previousNodes }));
      }
      notify.error("Failed to save custom provider order");
    }
  };

  const oauthEntries = useMemo(() =>
    sortByPriority(
      Object.entries(OAUTH_PROVIDERS).filter(
        ([key, info]) =>
          !info.hidden &&
          matchSearch(info.name) &&
          matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
      ),
      "oauth",
    ), [sortByPriority, matchSearch, matchStatus, getProviderStats]);

  const freeEntries = useMemo(() =>
    Object.entries(FREE_PROVIDERS)
      .filter(
        ([key, info]) =>
          !info.hidden &&
          matchSearch(info.name) &&
          matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
      )
      .sort(([, a], [, b]) => (b.noAuth ? 1 : 0) - (a.noAuth ? 1 : 0)), [matchSearch, matchStatus, getProviderStats]);

  const freeTierEntries = useMemo(() =>
    Object.entries(FREE_TIER_PROVIDERS)
      .filter(
        ([key, info]) =>
          !info.hidden &&
          matchSearch(info.name) &&
          (info.serviceKinds ?? ["llm"]).includes("llm") &&
          matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
      )
      .sort(([ka, a], [kb, b]) => {
        const pa = a.priority ?? 999;
        const pb = b.priority ?? 999;
        if (pa !== pb) return pa - pb;
        const noAuthDiff = (b.noAuth ? 1 : 0) - (a.noAuth ? 1 : 0);
        if (noAuthDiff !== 0) return noAuthDiff;
        const ca = getProviderStats(ka, dualAuthTypes(a, ka)).connected > 0 ? 0 : 1;
        const cb = getProviderStats(kb, dualAuthTypes(b, kb)).connected > 0 ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return (a.name || "").localeCompare(b.name || "");
      }), [matchSearch, matchStatus, getProviderStats]);

  // API Key: connected providers first, then alphabetical by name
  const apikeyEntries = useMemo(() =>
    Object.entries(APIKEY_PROVIDERS)
      .filter(
        ([key, info]) =>
          !info.hidden &&
          (info.serviceKinds ?? ["llm"]).includes("llm") &&
          matchSearch(info.name) &&
          matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
      )
      .sort(([ka, a], [kb, b]) => {
        const ca = getProviderStats(ka, dualAuthTypes(a, ka)).total > 0 ? 0 : 1;
        const cb = getProviderStats(kb, dualAuthTypes(b, kb)).total > 0 ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return (a.name || "").localeCompare(b.name || "");
      }), [matchSearch, matchStatus, getProviderStats]);
  const isApikeySearching = !!searchQuery.trim() || statusFilter !== "all";
  const visibleApikeyEntries = useMemo(() =>
    isApikeySearching || showAllApikey
      ? apikeyEntries
      : apikeyEntries.slice(0, APIKEY_INITIAL_VISIBLE), [isApikeySearching, showAllApikey, apikeyEntries]);
  const hiddenApikeyCount = apikeyEntries.length - APIKEY_INITIAL_VISIBLE;

  // Web Cookie: providers authenticated by a pasted browser/session cookie
  // (connections are stored with authType "cookie" — see POST /api/providers).
  const webCookieEntries = useMemo(() =>
    Object.entries(WEB_COOKIE_PROVIDERS)
      .filter(
        ([key, info]) =>
          !info.hidden &&
          (info.serviceKinds ?? ["llm"]).includes("llm") &&
          matchSearch(info.name) &&
          matchStatus(getProviderStats(key, "cookie"), info.noAuth),
      )
      .sort(([ka, a], [kb, b]) => {
        const ca = getProviderStats(ka, "cookie").total > 0 ? 0 : 1;
        const cb = getProviderStats(kb, "cookie").total > 0 ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return (a.name || "").localeCompare(b.name || "");
      }), [matchSearch, matchStatus, getProviderStats]);

  const handleCompatibleNodeCreated = (node, connection, closeModal) => {
    setProviderNodes((prev) => {
      const next = [...prev, node];
      setCached("/api/provider-nodes", (prevCache) => (prevCache ? { ...prevCache, nodes: next } : { nodes: next }));
      return next;
    });
    if (connection) {
      setConnections((prev) => {
        const next = [...prev, connection];
        setCached("/api/providers", (prevCache) => (prevCache ? { ...prevCache, connections: next } : { connections: next }));
        return next;
      });
    }
    closeModal();
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const hasAnyResult =
    oauthEntries.length > 0 ||
    freeEntries.length > 0 ||
    freeTierEntries.length > 0 ||
    apikeyEntries.length > 0 ||
    webCookieEntries.length > 0 ||
    customProviders.length > 0;

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      {!hasAnyResult && (
        <div className="text-center py-8 border border-dashed border-border rounded-xl">
          <span className="material-symbols-outlined text-[32px] text-text-muted mb-2">
            search_off
          </span>
          <p className="text-text-muted text-sm">
            No providers match your search or filters
          </p>
        </div>
      )}

      {/* Custom Providers (OpenAI/Anthropic Compatible) — dynamic */}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            Custom Providers
          </h2>
          <div className="grid grid-cols-1 gap-2 sm:flex sm:w-auto">
            <Button
              size="sm"
              icon="add"
              onClick={() => setShowAddAnthropicCompatibleModal(true)}
              className="w-full sm:w-auto"
            >
              Add Anthropic Compatible
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="add"
              onClick={() => setShowAddCompatibleModal(true)}
              className="w-full sm:w-auto"
            >
              Add OpenAI Compatible
            </Button>
          </div>
        </div>
        {customProviders.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-2 border border-dashed border-border rounded-xl text-text-muted text-sm">
            <span className="material-symbols-outlined text-[18px]">extension</span>
            <span>No custom providers</span>
          </div>
        ) : (
          <DndContext
            id="custom-providers-dnd"
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={handleCustomDragStart}
            onDragEnd={handleCustomDragEnd}
            onDragCancel={clearDragSuppression}
          >
            <SortableContext
              items={customProviders.map((p) => p.id)}
              strategy={rectSortingStrategy}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
                {customProviders.map((info) => (
                  <SortableCustomProviderCard
                    key={info.id}
                    providerId={info.id}
                    provider={info}
                    stats={getProviderStats(info.id, "apikey")}
                    onToggle={(active) =>
                      handleToggleProvider(info.id, "apikey", active)
                    }
                    suppressClickRef={suppressCardClickRef}
                  />
                ))}
              </div>
            </SortableContext>
            <DragOverlay>
              {activeCustomProvider ? (
                <div className="h-full w-full pointer-events-none opacity-95 shadow-2xl rounded-xl">
                  <ApiKeyProviderCard
                    providerId={activeCustomProvider.id}
                    provider={activeCustomProvider}
                    stats={getProviderStats(activeCustomProvider.id, "apikey")}
                    authType="compatible"
                    draggableCard
                  />
                </div>
              ) : null}
            </DragOverlay>
          </DndContext>
        )}
      </div>

      {/* OAuth Providers */}
      {oauthEntries.length > 0 && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            OAuth Providers
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "oauth"}
            onClick={() => handleBatchTest("oauth")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all OAuth connections"
            aria-label="Test all OAuth connections"
          >
            {testingMode === "oauth" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {oauthEntries.map(([key, info]) => {
            const authTypes = dualAuthTypes(info, key);
            return (
              <ProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, authTypes)}
                authType="oauth"
                onToggle={(active) => handleToggleProvider(key, authTypes, active)}
              />
            );
          })}
        </div>
      </div>
      )}

      {/* Free Tier Providers */}
      {(freeEntries.length > 0 || freeTierEntries.length > 0) && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            Free Tier Providers
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "free"}
            onClick={() => handleBatchTest("free")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all Free connections"
            aria-label="Test all Free provider connections"
          >
            {testingMode === "free" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {freeEntries.map(([key, info]) => {
            // Dual-auth (e.g. kiro): count/toggle oauth + apikey/api_key so the
            // card total matches the provider detail page.
            const freeAuthTypes = dualAuthTypes(info, key);
            return (
              <ProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, freeAuthTypes)}
                authType="free"
                onToggle={(active) =>
                  handleToggleProvider(key, freeAuthTypes, active)
                }
              />
            );
          })}
          {freeTierEntries.map(([key, info]) => {
            const freeAuthTypes = dualAuthTypes(info, key);
            return (
              <ApiKeyProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, freeAuthTypes)}
                authType={Array.isArray(freeAuthTypes) ? (freeAuthTypes[0] ?? "apikey") : freeAuthTypes}
                onToggle={(active) => handleToggleProvider(key, freeAuthTypes, active)}
              />
            );
          })}
        </div>
      </div>
      )}

      {/* API Key Providers — fixed list */}
      {apikeyEntries.length > 0 && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            API Key Providers{" "}
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "apikey"}
            onClick={() => handleBatchTest("apikey")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all API Key connections"
            aria-label="Test all API Key connections"
          >
            {testingMode === "apikey" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {visibleApikeyEntries.map(([key, info]) => {
            // Some API-key providers also support OAuth (e.g. OpenDesign Go,
            // OpenCode Go/Zen); count/toggle oauth + apikey/api_key so OAuth
            // connections show on the card and match the detail page.
            const authTypes = dualAuthTypes(info, key);
            return (
              <ApiKeyProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, authTypes)}
                authType="apikey"
                onToggle={(active) => handleToggleProvider(key, authTypes, active)}
              />
            );
          })}
          {webCookieEntries.map(([key, info]) => (
            <ApiKeyProviderCard
              key={key}
              providerId={key}
              provider={info}
              stats={getProviderStats(key, "cookie")}
              authType="cookie"
              onToggle={(active) => handleToggleProvider(key, "cookie", active)}
            />
          ))}
        </div>
        {!isApikeySearching && !showAllApikey && hiddenApikeyCount > 0 && (
          <button
            onClick={() => setShowAllApikey(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-primary/40 px-3 py-2.5 text-sm font-medium text-primary transition-colors hover:border-primary hover:bg-primary/5"
          >
            <span className="material-symbols-outlined text-[16px]">expand_more</span>
            Show all {apikeyEntries.length} providers
          </button>
        )}
      </div>
      )}

      <AddCompatibleModal
        variant="openai"
        isOpen={showAddCompatibleModal}
        onClose={() => setShowAddCompatibleModal(false)}
        onCreated={(node, connection) =>
          handleCompatibleNodeCreated(node, connection, () => setShowAddCompatibleModal(false))
        }
      />
      <AddCompatibleModal
        variant="anthropic"
        isOpen={showAddAnthropicCompatibleModal}
        onClose={() => setShowAddAnthropicCompatibleModal(false)}
        onCreated={(node, connection) =>
          handleCompatibleNodeCreated(node, connection, () => setShowAddAnthropicCompatibleModal(false))
        }
      />

      <Modal
        isOpen={!!testResults}
        onClose={() => setTestResults(null)}
        title="Test Results"
        size="xl"
      >
        {testResults && <ProviderTestResultsView results={testResults} />}
      </Modal>
    </div>
  );
}

const ProviderCard = memo(function ProviderCard({ providerId, provider, stats, authType, onToggle }) {
  const { connected, error, errorCode, errorTime, allDisabled } = stats;
  const isNoAuth = !!provider.noAuth;

  const dotColors = {
    free: "bg-green-500",
    oauth: "bg-blue-500",
    apikey: "bg-amber-500",
    compatible: "bg-orange-500",
  };
  const dotLabels = {
    free: "Free",
    oauth: "OAuth",
    apikey: "API Key",
    compatible: "Compatible",
  };

  return (
    <div className="group relative min-w-0">
      <Link
        href={`/dashboard/providers/${providerId}`}
        onMouseEnter={prefetchProviderDetail}
        onFocus={prefetchProviderDetail}
        className="block"
      >
      <Card
        padding="xs"
        className={`h-full hover:bg-black/[0.01] dark:hover:bg-white/[0.01] transition-colors cursor-pointer ${allDisabled ? "opacity-50" : ""}`}
      >
        <div className="flex min-w-0 items-center justify-between gap-3 pr-12">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="size-8 shrink-0 rounded-lg flex items-center justify-center"
              style={{
                backgroundColor: `${provider.color?.length > 7 ? provider.color : provider.color + "15"}`,
              }}
            >
              <ProviderIcon
                src={`/providers/${provider.id}.png`}
                alt={provider.name}
                size={30}
                className="object-contain rounded-lg max-w-[32px] max-h-[32px]"
                fallbackText={
                  provider.textIcon || provider.id.slice(0, 2).toUpperCase()
                }
                fallbackColor={provider.color}
              />
            </div>
            <div className="min-w-0">
              <h3 className="truncate font-semibold">{provider.name}</h3>
              <div className="flex min-w-0 items-center gap-1.5 text-xs flex-wrap">
                {allDisabled ? (
                  <Badge variant="default" size="sm">
                    <span className="flex items-center gap-1">
                      <span className="material-symbols-outlined !text-[12px] leading-none">
                        pause_circle
                      </span>
                      Disabled
                    </span>
                  </Badge>
                ) : isNoAuth ? (
                  <Badge variant="success" size="sm" dot>Ready</Badge>
                ) : (
                  <>
                    {getStatusDisplay(connected, error, errorCode)}
                    {errorTime && (
                      <span className="text-text-muted">{errorTime}</span>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </Card>
      </Link>
      {stats.total > 0 && (
        <div className="absolute right-3 top-1/2 z-10 -translate-y-1/2 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <Toggle
            size="sm"
            checked={!allDisabled}
            onChange={(next) => onToggle?.(next)}
            title={allDisabled ? "Enable provider" : "Disable provider"}
          />
        </div>
      )}
    </div>
  );
}, (prev, next) =>
  prev.providerId === next.providerId &&
  prev.provider === next.provider &&
  prev.stats === next.stats &&
  prev.authType === next.authType
);

ProviderCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  provider: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    color: PropTypes.string,
    textIcon: PropTypes.string,
  }).isRequired,
  stats: PropTypes.shape({
    connected: PropTypes.number,
    error: PropTypes.number,
    errorCode: PropTypes.string,
    errorTime: PropTypes.string,
  }).isRequired,
  authType: PropTypes.string,
  onToggle: PropTypes.func,
};

const SortableCustomProviderCard = memo(function SortableCustomProviderCard({
  providerId,
  provider,
  stats,
  onToggle,
  suppressClickRef,
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: providerId });

  const { onKeyDown: dragHandleKeyDown, ...pointerListeners } = listeners || {};

  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`min-w-0 h-full touch-none ${isDragging ? "opacity-35" : ""}`}
      {...pointerListeners}
    >
      <ApiKeyProviderCard
        providerId={providerId}
        provider={provider}
        stats={stats}
        authType="compatible"
        onToggle={onToggle}
        draggableCard
        suppressClickRef={suppressClickRef}
        dragHandleAttributes={attributes}
        dragHandleKeyDown={dragHandleKeyDown}
      />
    </div>
  );
}, (prev, next) =>
  prev.providerId === next.providerId &&
  prev.provider === next.provider &&
  prev.stats === next.stats
);

SortableCustomProviderCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  provider: PropTypes.object.isRequired,
  stats: PropTypes.object.isRequired,
  onToggle: PropTypes.func,
  suppressClickRef: PropTypes.shape({ current: PropTypes.bool }),
};

const ApiKeyProviderCard = memo(function ApiKeyProviderCard({
  providerId,
  provider,
  stats,
  authType,
  onToggle,
  draggableCard = false,
  suppressClickRef = null,
  dragHandleAttributes = null,
  dragHandleKeyDown = null,
}) {
  const { connected, error, errorCode, errorTime, allDisabled } = stats;
  const isCompatible = providerId.startsWith(OPENAI_COMPATIBLE_PREFIX);
  const isAnthropicCompatible = providerId.startsWith(
    ANTHROPIC_COMPATIBLE_PREFIX,
  );

  const dotColors = {
    free: "bg-green-500",
    oauth: "bg-blue-500",
    apikey: "bg-amber-500",
    compatible: "bg-orange-500",
  };
  const dotLabels = {
    free: "Free",
    oauth: "OAuth",
    apikey: "API Key",
    compatible: "Compatible",
  };

  const getIconPath = () => {
    if (isCompatible && provider.apiType)
      return provider.apiType === "responses"
        ? "/providers/oai-r.png"
        : "/providers/oai-cc.png";
    if (isAnthropicCompatible) return "/providers/anthropic-m.png";
    return getProviderIconSrc(provider.id);
  };

  return (
    <div className="group relative h-full min-w-0">
      <Link
        href={`/dashboard/providers/${providerId}`}
        draggable={false}
        onMouseEnter={prefetchProviderDetail}
        onFocus={prefetchProviderDetail}
        onClick={(e) => {
          if (suppressClickRef?.current) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        className="block h-full"
      >
      <Card
        padding="xs"
        className={`relative h-full hover:bg-black/[0.01] dark:hover:bg-white/[0.01] transition-colors ${draggableCard ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"} ${allDisabled ? "opacity-50" : ""}`}
      >
        {draggableCard && dragHandleAttributes && (
          <button
            type="button"
            {...dragHandleAttributes}
            onKeyDown={dragHandleKeyDown || undefined}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            aria-label={`Reorder ${provider.name}`}
            className="sr-only focus:not-sr-only focus:absolute focus:right-2 focus:top-2 focus:z-10 focus:rounded focus:bg-surface focus:px-1.5 focus:py-0.5 focus:text-[11px] focus:text-primary"
          >
            Reorder
          </button>
        )}
        <div className="flex min-w-0 items-center justify-between gap-3 pr-12">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="size-8 shrink-0 rounded-lg flex items-center justify-center"
              style={{
                backgroundColor: `${provider.color?.length > 7 ? provider.color : provider.color + "15"}`,
              }}
            >
              <ProviderIcon
                src={getIconPath()}
                alt={provider.name}
                size={30}
                className="object-contain rounded-lg max-w-[30px] max-h-[30px]"
                fallbackText={
                  provider.textIcon || provider.id.slice(0, 2).toUpperCase()
                }
                fallbackColor={provider.color}
              />
            </div>
            <div className="min-w-0">
              <h3 className="truncate font-semibold">{provider.name}</h3>
              <div className="flex min-w-0 items-center gap-1.5 text-xs flex-wrap">
                {allDisabled ? (
                  <Badge variant="default" size="sm">
                    <span className="flex items-center gap-1">
                      <span className="material-symbols-outlined !text-[12px] leading-none">
                        pause_circle
                      </span>
                      Disabled
                    </span>
                  </Badge>
                ) : (
                  <>
                    {getStatusDisplay(connected, error, errorCode)}
                    {isCompatible && (
                      <Badge variant="default" size="sm">
                        {provider.apiType === "responses"
                          ? "Responses"
                          : "Chat"}
                      </Badge>
                    )}
                    {isAnthropicCompatible && (
                      <Badge variant="default" size="sm">
                        Messages
                      </Badge>
                    )}
                    {errorTime && (
                      <span className="text-text-muted">{errorTime}</span>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </Card>
      </Link>
      {stats.total > 0 && (
        <div
          className="absolute right-3 top-1/2 z-10 -translate-y-1/2 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Toggle
            size="sm"
            checked={!allDisabled}
            onChange={(next) => onToggle?.(next)}
            title={allDisabled ? "Enable provider" : "Disable provider"}
          />
        </div>
      )}
    </div>
  );
}, (prev, next) =>
  prev.providerId === next.providerId &&
  prev.provider === next.provider &&
  prev.stats === next.stats &&
  prev.authType === next.authType &&
  prev.draggableCard === next.draggableCard &&
  prev.dragHandleAttributes === next.dragHandleAttributes &&
  prev.dragHandleKeyDown === next.dragHandleKeyDown
);

ApiKeyProviderCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  provider: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    color: PropTypes.string,
    textIcon: PropTypes.string,
    apiType: PropTypes.string,
  }).isRequired,
  stats: PropTypes.shape({
    connected: PropTypes.number,
    error: PropTypes.number,
    errorCode: PropTypes.string,
    errorTime: PropTypes.string,
  }).isRequired,
  authType: PropTypes.string,
  onToggle: PropTypes.func,
  draggableCard: PropTypes.bool,
  suppressClickRef: PropTypes.shape({ current: PropTypes.bool }),
  dragHandleAttributes: PropTypes.object,
  dragHandleKeyDown: PropTypes.func,
};

function ProviderTestResultsView({ results }) {
  if (results.error && !results.results) {
    return (
      <div className="text-center py-6">
        <span className="material-symbols-outlined text-red-500 text-[32px] mb-2 block">
          error
        </span>
        <p className="text-sm text-red-700 dark:text-red-400">{results.error}</p>
      </div>
    );
  }

  const { summary, mode } = results;
  const items = results.results || [];
  const modeLabel =
    {
      oauth: "OAuth",
      free: "Free",
      apikey: "API Key",
      provider: "Provider",
      all: "All",
    }[mode] || mode;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {summary && (
        <div className="flex flex-wrap items-center gap-2 text-xs mb-1 sm:gap-3">
          <span className="text-text-muted">{modeLabel} Test</span>
          <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 font-medium">
            {summary.passed} passed
          </span>
          {summary.failed > 0 && (
            <span className="px-2 py-0.5 rounded bg-red-500/15 text-red-700 dark:text-red-400 font-medium">
              {summary.failed} failed
            </span>
          )}
          <span className="text-text-muted sm:ml-auto">
            {summary.total} tested
          </span>
        </div>
      )}
      {items.map((r, i) => (
        <div
          key={r.connectionId || i}
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-xs dark:bg-white/[0.03] sm:flex-nowrap"
        >
          <span
            className={`material-symbols-outlined text-[16px] ${r.valid ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}
          >
            {r.valid ? "check_circle" : "error"}
          </span>
          <div className="min-w-0 flex-[1_1_160px]">
            <span className="block truncate font-medium sm:inline">
              {r.connectionName}
            </span>
            <span className="block truncate text-text-muted sm:ml-1.5 sm:inline">
              ({r.provider})
            </span>
          </div>
          {r.latencyMs !== undefined && (
            <span className="shrink-0 text-text-muted font-mono tabular-nums">
              {r.latencyMs}ms
            </span>
          )}
          <span
            className={`shrink-0 text-[10px] uppercase font-bold px-1.5 py-0.5 rounded ${
              r.valid
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-red-500/15 text-red-700 dark:text-red-400"
            }`}
          >
            {r.valid ? "OK" : r.diagnosis?.type || "ERROR"}
          </span>
        </div>
      ))}
      {items.length === 0 && (
        <div className="text-center py-4 text-text-muted text-sm">
          No active connections found for this group.
        </div>
      )}
    </div>
  );
}

ProviderTestResultsView.propTypes = {
  results: PropTypes.shape({
    mode: PropTypes.string,
    results: PropTypes.array,
    summary: PropTypes.shape({
      total: PropTypes.number,
      passed: PropTypes.number,
      failed: PropTypes.number,
    }),
    error: PropTypes.string,
  }).isRequired,
};
