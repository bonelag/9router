export const STATUS_FILTER_OPTIONS = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "none", label: "No connection" },
];

// noAuth providers (e.g. free proxies) are always usable even though they
// never have a stored connection record, so they never fall into "none".
export function getConnectionStatus(stats, isNoAuth = false) {
  if (isNoAuth) return "active";
  if (!stats || stats.total === 0) return "none";
  return stats.allDisabled ? "inactive" : "active";
}

export function matchesStatusFilter(statusFilter, stats, isNoAuth = false) {
  if (statusFilter === "all") return true;
  return getConnectionStatus(stats, isNoAuth) === statusFilter;
}

export const CUSTOM_NODE_TYPES = new Set([
  "openai-compatible",
  "anthropic-compatible",
]);

export const CUSTOM_NODE_META = {
  "openai-compatible": {
    fallbackName: "OpenAI Compatible",
    color: "#10A37F",
    textIcon: "OC",
  },
  "anthropic-compatible": {
    fallbackName: "Anthropic Compatible",
    color: "#D97757",
    textIcon: "AC",
  },
};

export function isCustomProviderNode(node) {
  return !!node && CUSTOM_NODE_TYPES.has(node.type);
}

export function sortProviderNodesByOrder(nodes = []) {
  if (!Array.isArray(nodes)) return [];
  return nodes
    .map((node, index) => ({ node, index }))
    .sort((a, b) => {
      const oa = Number.isFinite(a.node?.sortOrder)
        ? a.node.sortOrder
        : Number.MAX_SAFE_INTEGER;
      const ob = Number.isFinite(b.node?.sortOrder)
        ? b.node.sortOrder
        : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.index - b.index;
    })
    .map(({ node }) => node);
}

export function mapCustomProviderNode(node) {
  const meta = CUSTOM_NODE_META[node?.type] || CUSTOM_NODE_META["openai-compatible"];
  return {
    id: node.id,
    type: node.type,
    name: node.name || meta.fallbackName,
    color: meta.color,
    textIcon: meta.textIcon,
    ...(node.type === "openai-compatible" ? { apiType: node.apiType } : {}),
  };
}

export function reorderCustomProviderNodes(nodes = [], activeId, overId) {
  if (!Array.isArray(nodes) || !activeId || !overId || activeId === overId) {
    return nodes;
  }

  const sorted = sortProviderNodesByOrder(nodes);
  const customIndices = [];
  const customNodes = [];

  for (let i = 0; i < sorted.length; i += 1) {
    if (isCustomProviderNode(sorted[i])) {
      customIndices.push(i);
      customNodes.push(sorted[i]);
    }
  }

  const oldIndex = customNodes.findIndex((n) => n.id === activeId);
  const newIndex = customNodes.findIndex((n) => n.id === overId);
  if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) {
    return nodes;
  }

  const reorderedCustom = [...customNodes];
  const [moved] = reorderedCustom.splice(oldIndex, 1);
  reorderedCustom.splice(newIndex, 0, moved);

  const next = [...sorted];
  for (let i = 0; i < customIndices.length; i += 1) {
    next[customIndices[i]] = { ...reorderedCustom[i], sortOrder: i };
  }
  return next;
}

export function sortProviderCards(cards) {
  const isReady = ({ info, stats }) => !stats.allDisabled && Boolean(info.noAuth || stats.hasActiveConnection);
  return [...cards].sort((a, b) =>
    Number(isReady(b)) - Number(isReady(a)) ||
    (a.info.priority ?? 999) - (b.info.priority ?? 999) ||
    (a.info.name || "").localeCompare(b.info.name || ""),
  );
}
