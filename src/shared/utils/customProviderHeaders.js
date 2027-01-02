export const DEFAULT_CHROME_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

export const USER_AGENT_PRESETS = [
  {
    id: "codex",
    label: "Codex CLI",
    userAgent: "codex_cli_rs/0.177.1",
    headers: [{ key: "originator", value: "codex_cli_rs" }],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    userAgent: "claude-cli/2.1.337 (external, cli)",
    headers: [{ key: "x-app", value: "cli" }],
  },
  {
    id: "opencode",
    label: "OpenCode",
    userAgent: "opencode/latest/2.7.0/cli",
    headers: [{ key: "x-opencode-client", value: "cli" }],
  },
  {
    id: "opencode-google",
    label: "OpenCode (Google AI SDK)",
    userAgent: "opencode/1.2.27 ai-sdk/google",
    headers: [{ key: "x-opencode-client", value: "cli" }],
  },
  {
    id: "pi",
    label: "Pi Coding Agent",
    userAgent: "pi-coding-agent/1.0.0",
    headers: [],
  },
  {
    id: "omp",
    label: "Oh My Pi (OMP)",
    userAgent: "oh-my-pi/1.0.0",
    headers: [],
  },
  {
    id: "deepseek-harness",
    label: "DeepSeek Harness",
    userAgent: "deepseek-harness/1.0.0",
    headers: [],
  },
  {
    id: "deepseek-tui",
    label: "DeepSeek TUI",
    userAgent: "deepseek-tui/1.0.0",
    headers: [],
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    userAgent: "GeminiCLI/0.34.0/gemini-2.5-pro (win32; x64; terminal)",
    headers: [],
  },
  {
    id: "chrome",
    label: "Chrome (Default)",
    userAgent: DEFAULT_CHROME_USER_AGENT,
    headers: [],
  },
];

export function findUserAgentPresetId(customUserAgent) {
  const trimmed = String(customUserAgent || "").trim();
  if (!trimmed) return "";
  const match = USER_AGENT_PRESETS.find((preset) => preset.userAgent === trimmed);
  return match ? match.id : "";
}

export function applyUserAgentPreset(presetId, currentHeaders = []) {
  const preset = USER_AGENT_PRESETS.find((p) => p.id === presetId);
  if (!preset) return null;

  const presetCompanionPairs = new Set();
  for (const item of USER_AGENT_PRESETS) {
    for (const h of item.headers || []) {
      const k = String(h?.key || "").trim().toLowerCase();
      const v = String(h?.value || "").trim();
      if (k) presetCompanionPairs.add(`${k}\0${v}`);
    }
  }

  const nextHeaders = [];
  const existingKeys = new Set();
  for (const header of Array.isArray(currentHeaders) ? currentHeaders : []) {
    const rawKey = String(header?.key || "");
    const rawVal = String(header?.value || "");
    const normalizedKey = rawKey.trim().toLowerCase();
    const pairKey = `${normalizedKey}\0${rawVal.trim()}`;
    if (normalizedKey && presetCompanionPairs.has(pairKey)) {
      continue;
    }
    if (normalizedKey) existingKeys.add(normalizedKey);
    nextHeaders.push({ key: rawKey, value: rawVal });
  }

  for (const h of preset.headers || []) {
    const normalizedKey = String(h.key || "").trim().toLowerCase();
    if (!normalizedKey || existingKeys.has(normalizedKey)) continue;
    existingKeys.add(normalizedKey);
    nextHeaders.push({ key: h.key, value: h.value });
  }

  return {
    customUserAgent: preset.id === "chrome" ? "" : preset.userAgent,
    customHeaders: nextHeaders,
  };
}

const isUserAgentHeader = (key) =>
  typeof key === "string" && key.trim().toLowerCase() === "user-agent";

export function splitCustomProviderHeaders(headers = []) {
  let customUserAgent = "";
  const customHeaders = [];

  for (const header of Array.isArray(headers) ? headers : []) {
    if (isUserAgentHeader(header?.key)) {
      const value = String(header?.value || "").trim();
      customUserAgent = value === DEFAULT_CHROME_USER_AGENT ? "" : value;
      continue;
    }
    customHeaders.push({ key: header?.key || "", value: header?.value || "" });
  }

  return { customUserAgent, customHeaders };
}

export function buildCustomProviderHeaders(customUserAgent, headers = []) {
  const userAgent = String(customUserAgent || "").trim() || DEFAULT_CHROME_USER_AGENT;
  const customHeaders = (Array.isArray(headers) ? headers : [])
    .filter((header) => header?.key?.trim() && !isUserAgentHeader(header.key))
    .map((header) => ({
      key: header.key.trim(),
      value: String(header.value || "").trim(),
    }));

  return [{ key: "User-Agent", value: userAgent }, ...customHeaders];
}
