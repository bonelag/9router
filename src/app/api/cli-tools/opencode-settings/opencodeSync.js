import fs from "fs/promises";
import path from "path";
import os from "os";
import { loadModelResolutionContext, resolveOpenCodeModelEntryMeta } from "@/lib/modelLimits";

export const getOpenCodeConfigDir = () => path.join(os.homedir(), ".config", "opencode");
export const getOpenCodeConfigPath = () => path.join(getOpenCodeConfigDir(), "opencode.json");

export function parseOpenCodeJson(content) {
  if (typeof content !== "string") return null;
  // Preserve commas inside JSON string literals while stripping trailing JSONC commas.
  const stripped = content.replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (m, str, tail) => str ?? tail);
  return JSON.parse(stripped);
}

export async function readOpenCodeConfig(configPath = getOpenCodeConfigPath()) {
  try {
    const content = await fs.readFile(configPath, "utf-8");
    return parseOpenCodeJson(content);
  } catch {
    return null;
  }
}

export function buildEffortVariants(thinkingLevels) {
  if (!Array.isArray(thinkingLevels) || thinkingLevels.length === 0) return null;
  return Object.fromEntries(thinkingLevels.map((level) => [level, { reasoningEffort: level }]));
}

export function buildOpenCodeModelEntry(modelKey, existingEntry, resolutionCtx) {
  const meta = resolveOpenCodeModelEntryMeta(modelKey, resolutionCtx);
  const entry = {
    name: modelKey,
    limit: meta.limit,
    modalities: { input: ["text", "image"], output: ["text"] },
  };
  // Keep variants the user already tuned; only generate them when absent.
  const variants = existingEntry?.variants || buildEffortVariants(meta?.thinkingLevels);
  if (variants) entry.variants = variants;
  return entry;
}

/**
 * Refresh `limit` (`context` / `output`) on models already registered under
 * `provider["9router"].models` in `~/.config/opencode/opencode.json`.
 * No-op when OpenCode isn't configured with 9Router.
 */
export async function syncOpenCodeModelLimits({
  configPath = getOpenCodeConfigPath(),
  context = null,
} = {}) {
  const config = await readOpenCodeConfig(configPath);
  const models = config?.provider?.["9router"]?.models;
  if (!models || typeof models !== "object" || Array.isArray(models)) return false;

  const modelKeys = Object.keys(models);
  if (modelKeys.length === 0) return false;

  const resolutionCtx = context || (await loadModelResolutionContext());
  let changed = false;

  for (const modelKey of modelKeys) {
    const existingEntry = models[modelKey];
    if (!existingEntry || typeof existingEntry !== "object" || Array.isArray(existingEntry)) continue;
    const nextLimit = resolveOpenCodeModelEntryMeta(modelKey, resolutionCtx).limit;
    if (
      existingEntry.limit?.context !== nextLimit.context
      || existingEntry.limit?.output !== nextLimit.output
    ) {
      models[modelKey] = { ...existingEntry, limit: nextLimit };
      changed = true;
    }
  }

  if (!changed) return false;
  await fs.writeFile(configPath, JSON.stringify(config, null, 2));
  return true;
}
