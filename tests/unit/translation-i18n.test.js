import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savePreferredLocale } from "../../src/i18n/preference.js";
import {
  __clearLocaleCacheForTests,
  initRuntimeI18n,
  reloadTranslations,
  translate,
} from "../../src/i18n/runtime.js";

const REQUIRED_TRANSLATOR_KEYS = [
  "User Message Translator",
  "Translate non-English user prompts to English on enabled custom providers or models",
  "Engine Selection Mode",
  "Auto selects the fastest healthy free engine from latency benchmark results",
  "Auto (Fastest)",
  "Manual",
  "Selected Auto Engine",
  "Primary Engine",
  "Currently using {engine} ({ms}ms)",
  "Defaulting to {engine} — run latency test below to measure fastest engine",
  "Using {engine} as primary engine",
  "Translation Engine",
  "error",
  "Auto Fallback on Error",
  "Automatically switch to the next fastest engine if the primary fails, times out, or hits a rate limit",
  "Engine Timeout (ms)",
  "Per-engine network timeout before failing over or keeping original text (1000–30000 ms)",
  "Engine Latency Benchmark ({count} Free Engines)",
  "Tests all engines in parallel to measure real response latency and output quality",
  "Last tested: {time}",
  "Test Latency",
  "Testing...",
  "Benchmark sample text",
  "Engine",
  "Latency",
  "Sample Output / Error",
  "Action",
  "Auto Active",
  "Selected",
  "Unknown error",
  "Use",
  "Translation Cache ({days}-Day TTL)",
  "Loading cache stats...",
  "{count} cached segment ({size}) · Preserves exact translations for LLM prompt-cache hits",
  "{count} cached segments ({size}) · Preserves exact translations for LLM prompt-cache hits",
  "Clear Cache",
  "Clear Translation Cache",
  "Delete all cached user message translations? Future requests will re-translate non-English prompts and may temporarily miss upstream prompt caches.",
  "Fastest engine: {engine} ({ms}ms)",
  "No translation engine succeeded during benchmark",
  "Benchmark failed",
  "Failed to update translator settings",
  "Failed to update translator timeout",
  "Failed to save benchmark results",
  "Translation cache cleared",
  "Failed to clear translation cache",
  "Translate User Messages to English",
  "Translates non-English user prompts to English for all models in this custom provider (30-day cached for prompt-cache hits; per-model overrides take priority).",
  "Translator settings",
  "Failed to update provider translation toggle",
  "Translating non-English user messages to English",
  "Edit Model Settings",
  "Context window",
  "Leave empty to inherit ({value}).",
  "Leave empty to inherit the detected context window.",
  "Effort override",
  "Default (client / model)",
  "Used when the client request omits effort — overrides the provider-level thinking config.",
  "Translate user messages (to English)",
  "Default (Inherit provider: On)",
  "Default (Inherit provider: Off)",
  "Default (Off)",
  "On (Translate to English)",
  "Off (Do not translate)",
  "Translates non-English user prompts into English with 30-day caching before dispatch.",
  "Custom System Prompt",
  "Applies only when calling this model. Empty text injects nothing.",
  "Accounts",
  "Requests for this model rotate only through the selected accounts. All active accounts are selected by default.",
  "All active accounts (default)",
  "Context window must be a positive number",
  "Select at least one account",
  "Failed to save model settings",
  "Failed to reset model settings",
  "Scroll to latest message",
];

const viRaw = readFileSync(new URL("../../public/i18n/literals/vi.json", import.meta.url), "utf8");
const jaRaw = readFileSync(new URL("../../public/i18n/literals/ja.json", import.meta.url), "utf8");

describe("User Message Translator & UI i18n coverage (EN/VI + default EN fallback)", () => {
  beforeEach(() => {
    __clearLocaleCacheForTests();
    const values = new Map();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    });
    vi.stubGlobal("document", {
      cookie: "",
      body: {
        closest: () => null,
      },
      querySelectorAll: () => [],
      createTreeWalker: () => ({ nextNode: () => null }),
    });
    vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 });
    vi.stubGlobal("MutationObserver", class {
      observe() {}
      takeRecords() { return []; }
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (String(url) === "/api/locale") {
          return Response.json({ success: true });
        }
        if (String(url) === "/i18n/literals/vi.json") {
          return new Response(viRaw, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (String(url) === "/i18n/literals/ja.json") {
          return new Response(jaRaw, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      })
    );
  });

  afterEach(() => {
    __clearLocaleCacheForTests();
    vi.unstubAllGlobals();
  });

  it("keeps public/i18n/literals/vi.json valid with zero duplicate keys", () => {
    const parsed = JSON.parse(viRaw);
    expect(typeof parsed).toBe("object");

    // Count `"key":` occurrences at top-level indentation to ensure no duplicate literal entries
    const keyMatches = [...viRaw.matchAll(/^  ("(?:\\.|[^"\\])*")\s*:/gm)].map((m) =>
      JSON.parse(m[1])
    );
    const seen = new Set();
    const duplicates = [];
    for (const k of keyMatches) {
      if (seen.has(k)) duplicates.push(k);
      seen.add(k);
    }
    expect(duplicates).toEqual([]);
  });

  it("defines non-empty Vietnamese translations for every translator/modal/scroll literal key", () => {
    const viDict = JSON.parse(viRaw);
    for (const key of REQUIRED_TRANSLATOR_KEYS) {
      expect(viDict[key], `Missing vi.json key: ${key}`).toEqual(expect.any(String));
      expect(viDict[key].trim(), `Empty vi.json value for: ${key}`).not.toBe("");
      expect(viDict[key], `Untranslated vi.json value for: ${key}`).not.toBe(key);
    }
  });

  it("translates to Vietnamese on vi, preserves English on en, and falls back to English default on other locales when missing", async () => {
    await savePreferredLocale("vi");
    await initRuntimeI18n();

    for (const key of REQUIRED_TRANSLATOR_KEYS) {
      const translated = translate(key);
      expect(translated).not.toBe(key);
      expect(translated.trim()).not.toBe("");
    }
    expect(translate("User Message Translator")).toBe("Dịch tin nhắn người dùng");
    expect(translate("  Translate user messages (to English) ")).toBe(
      "  Dịch tin nhắn người dùng (sang tiếng Anh) "
    );

    // Switch to English -> exact source literals returned
    await savePreferredLocale("en");
    await reloadTranslations();
    expect(translate("User Message Translator")).toBe("User Message Translator");
    expect(translate("Edit Model Settings")).toBe("Edit Model Settings");

    // Switch to another locale (e.g. ja) -> existing Japanese keys translate, missing new keys default cleanly to English
    await savePreferredLocale("ja");
    await reloadTranslations();
    expect(translate("User Message Translator")).toBe("User Message Translator");
    expect(translate("Translate User Messages to English")).toBe("Translate User Messages to English");
    expect(translate("Scroll to latest message")).toBe("Scroll to latest message");
  });
});
