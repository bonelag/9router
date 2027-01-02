"use server";

import { NextResponse } from "next/server";
import { findExecutableInPath, invalidateCliStatusesCache } from "@/lib/cliTools/executableLookup";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { DEFAULT_PLUGINS } from "@/shared/constants/coworkPlugins";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { formatAnthropicModelList } from "@/app/api/v1/models/clientAdapters.js";
import { claudeCompactConfig, isValidClaudeCompactModel, readCompactHeaders } from "@/shared/constants/cliTools";

function setCompactModel(settings, model) {
  const env = settings.env;
  if (model) {
    const { env: compactEnv, ...preferences } = claudeCompactConfig(model, settings);
    Object.assign(env, compactEnv);
    Object.assign(settings, preferences);
    return;
  }

  const { model: current, other } = readCompactHeaders(env);
  const previous = settings._9routerCompactRestore;
  if (!current && !previous) return;
  if (other) env.ANTHROPIC_CUSTOM_HEADERS = other;
  else delete env.ANTHROPIC_CUSTOM_HEADERS;
  if (!previous) return;
  if (env.CLAUDE_CODE_GATEWAY_HINT_HEADERS === "1") {
    if (typeof previous.hints === "string") env.CLAUDE_CODE_GATEWAY_HINT_HEADERS = previous.hints;
    else delete env.CLAUDE_CODE_GATEWAY_HINT_HEADERS;
  }
  if (settings.precomputeCompactionEnabled === false) {
    if (typeof previous.precompute === "boolean") settings.precomputeCompactionEnabled = previous.precompute;
    else delete settings.precomputeCompactionEnabled;
  }
  delete settings._9routerCompactRestore;
}

// Exa MCP def — reuse from coworkPlugins (DRY).
const EXA_PLUGIN = DEFAULT_PLUGINS.find((p) => p.name === "exa");
const buildExaMcpEntry = () => ({
  type: EXA_PLUGIN.transport,
  url: EXA_PLUGIN.url,
});

// Get claude settings path based on OS
const getClaudeSettingsPath = () => {
  const homeDir = os.homedir();
  return path.join(homeDir, ".claude", "settings.json");
};

// Claude Code CLI reads mcpServers from ~/.claude.json (NOT settings.json).
const getClaudeJsonPath = () => path.join(os.homedir(), ".claude.json");

const readClaudeJson = async () => {
  try {
    const content = await fs.readFile(getClaudeJsonPath(), "utf-8");
    return JSON.parse(content.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
};

const writeClaudeJsonMcp = async (mcpServers) => {
  const filePath = getClaudeJsonPath();
  let data = {};
  try {
    data = JSON.parse(await fs.readFile(filePath, "utf-8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    data.mcpServers = { ...(data.mcpServers || {}), ...mcpServers };
  } else if (data.mcpServers) {
    delete data.mcpServers.exa;
    if (Object.keys(data.mcpServers).length === 0) delete data.mcpServers;
  }
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
};


// Check if claude CLI is installed (via PATH lookup or config file exists)
const checkClaudeInstalled = async () => {
  if (await findExecutableInPath("claude")) return true;
  try {
    await fs.access(getClaudeSettingsPath());
    return true;
  } catch {
    return false;
  }
};

// Read current settings
const readSettings = async () => {
  try {
    const settingsPath = getClaudeSettingsPath();
    const content = await fs.readFile(settingsPath, "utf-8");
    // Tolerate JSONC (trailing commas) and treat unparseable files as "no config"
    // rather than throwing a 500 that the UI misreads as "tool not installed".
    const stripped = content.replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(stripped);
  } catch (error) {
    return null;
  }
};

// GET - Check claude CLI and read current settings
export async function GET() {
  try {
    const isInstalled = await checkClaudeInstalled();
    
    if (!isInstalled) {
      return NextResponse.json({
        installed: false,
        settings: null,
        message: "Claude CLI is not installed",
      });
    }

    const settings = await readSettings();
    const has9Router = !!(settings?.env?.ANTHROPIC_BASE_URL);
    const claudeJson = await readClaudeJson();

    return NextResponse.json({
      installed: true,
      settings,
      compactModel: readCompactHeaders(settings?.env).model,
      has9Router,
      exaMcpEnabled: !!claudeJson?.mcpServers?.exa,
      settingsPath: getClaudeSettingsPath(),
    });
  } catch (error) {
    console.log("Error checking claude settings:", error);
    return NextResponse.json(
      { error: "Failed to check claude settings" },
      { status: 500 }
    );
  }
}

// POST - Backup old fields and write new settings
export async function POST(request) {
  invalidateCliStatusesCache();
  try {
    const { env, exaMcpEnabled, autoCompactWindow, gatewayModelDiscovery, compactModel } = await request.json();

    if (!env || typeof env !== "object" || Array.isArray(env)) {
      return NextResponse.json({ error: "Invalid env object" }, { status: 400 });
    }
    if (compactModel !== undefined && compactModel !== "" && !isValidClaudeCompactModel(compactModel)) {
      return NextResponse.json({ error: "Invalid compact model" }, { status: 400 });
    }

    const settingsPath = getClaudeSettingsPath();
    const claudeDir = path.dirname(settingsPath);

    // Ensure .claude directory exists
    await fs.mkdir(claudeDir, { recursive: true });

    // Read current settings
    let currentSettings = {};
    try {
      const content = await fs.readFile(settingsPath, "utf-8");
      currentSettings = JSON.parse(content);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    // Normalize ANTHROPIC_BASE_URL to ensure /v1 suffix
    if (env.ANTHROPIC_BASE_URL) {
      env.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL.endsWith("/v1")
        ? env.ANTHROPIC_BASE_URL
        : `${env.ANTHROPIC_BASE_URL}/v1`;
    }

    const token = env.ANTHROPIC_AUTH_TOKEN;
    if (token != null && typeof token !== "string") {
      return NextResponse.json({ error: "Invalid API key" }, { status: 400 });
    }
    if (!token?.trim() || (token.trim() === "sk_9router" && currentSettings.env?.ANTHROPIC_AUTH_TOKEN)) {
      delete env.ANTHROPIC_AUTH_TOKEN;
    } else {
      env.ANTHROPIC_AUTH_TOKEN = token.trim();
    }

    // Merge new env with existing settings
    const newSettings = {
      ...currentSettings,
      hasCompletedOnboarding: true,
      env: {
        ...(currentSettings.env || {}),
        ...env,
      },
    };

    // CLAUDE_CODE_AUTO_COMPACT_WINDOW — the token threshold that triggers
    // auto-compact. Only set when a concrete value is chosen; "Default" removes
    // the key so Claude Code derives the window from the model.
    if (autoCompactWindow) {
      newSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(autoCompactWindow);
    } else {
      delete newSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    }

    // CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY — lets Claude Code query /v1/models
    // to discover and list all models exposed by the gateway.
    if (gatewayModelDiscovery !== undefined) {
      if (gatewayModelDiscovery) {
        newSettings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "true";
      } else {
        delete newSettings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
      }
    } else if (env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY !== undefined) {
      if (env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY === "true" || env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY === true) {
        newSettings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "true";
      } else {
        delete newSettings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
      }
    }

    if (compactModel !== undefined) setCompactModel(newSettings, compactModel.trim());
    // Write new settings
    await fs.writeFile(settingsPath, JSON.stringify(newSettings, null, 2));

    // Pre-write Claude Code gateway models cache (~/.claude/cache/gateway-models.json)
    const cacheDir = path.join(claudeDir, "cache");
    const gatewayCachePath = path.join(cacheDir, "gateway-models.json");
    if (newSettings.env?.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY === "true" && newSettings.env?.ANTHROPIC_BASE_URL) {
      try {
        const rawModels = await buildModelsList(["llm"]);
        const officialModels = [
          newSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL,
          newSettings.env.ANTHROPIC_DEFAULT_SONNET_MODEL,
          newSettings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
          newSettings.env.ANTHROPIC_DEFAULT_FABLE_MODEL,
        ].filter(Boolean);
        const anthropicModels = formatAnthropicModelList(rawModels, { officialModels });
        await fs.mkdir(cacheDir, { recursive: true });
        const cachePayload = {
          baseUrl: newSettings.env.ANTHROPIC_BASE_URL,
          fetchedAt: Date.now(),
          models: (anthropicModels.data || []).map((m) => ({
            id: m.id,
            display_name: m.display_name,
            description: m.description || "From gateway",
          })),
        };
        await fs.writeFile(gatewayCachePath, JSON.stringify(cachePayload, null, 2), "utf-8");
      } catch (cacheErr) {
        console.warn("Failed to pre-write gateway-models.json cache:", cacheErr);
      }
    } else {
      try {
        await fs.unlink(gatewayCachePath);
      } catch {}
    }

    // Exa MCP toggle — write to ~/.claude.json (CLI reads mcpServers from here).
    if (EXA_PLUGIN) {
      await writeClaudeJsonMcp(exaMcpEnabled ? { exa: buildExaMcpEntry() } : null);
    }

    return NextResponse.json({
      success: true,
      message: "Settings updated successfully",
    });
  } catch (error) {
    console.log("Error updating claude settings:", error);
    return NextResponse.json(
      { error: "Failed to update claude settings" },
      { status: 500 }
    );
  }
}

// Fields to remove when resetting
const RESET_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "API_TIMEOUT_MS",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
];

// DELETE - Reset settings (remove env fields)
export async function DELETE() {
  invalidateCliStatusesCache();
  try {
    const settingsPath = getClaudeSettingsPath();

    // Read current settings
    let currentSettings = {};
    try {
      const content = await fs.readFile(settingsPath, "utf-8");
      currentSettings = JSON.parse(content);
    } catch (error) {
      if (error.code === "ENOENT") {
        return NextResponse.json({
          success: true,
          message: "No settings file to reset",
        });
      }
      throw error;
    }

    // Remove specified env fields
    if (currentSettings.env) {
      setCompactModel(currentSettings, "");
      RESET_ENV_KEYS.forEach((key) => {
        delete currentSettings.env[key];
      });
      
      // Clean up empty env object
      if (Object.keys(currentSettings.env).length === 0) {
        delete currentSettings.env;
      }
    }

    // Remove injected MCP servers (Exa) from ~/.claude.json
    await writeClaudeJsonMcp(null);

    // Remove gateway models cache
    try {
      const cachePath = path.join(path.dirname(settingsPath), "cache", "gateway-models.json");
      await fs.unlink(cachePath);
    } catch {}

    // Write updated settings
    await fs.writeFile(settingsPath, JSON.stringify(currentSettings, null, 2));

    return NextResponse.json({
      success: true,
      message: "Settings reset successfully",
    });
  } catch (error) {
    console.log("Error resetting claude settings:", error);
    return NextResponse.json(
      { error: "Failed to reset claude settings" },
      { status: 500 }
    );
  }
}
