"use client";

import { useState, useEffect, useCallback, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import { Card, Button, Toggle, Input, Select } from "@/shared/components";
import { ConfirmModal } from "@/shared/components/Modal";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import {
  FREE_ENGINES,
  FREE_ENGINE_NAMES,
  DEFAULT_BENCHMARK_TEXT,
  DEFAULT_TRANSLATION_SETTINGS,
} from "open-sse/services/translationEnginesMeta.js";

function formatI18n(templateKey, vars = {}) {
  let text = translate(templateKey);
  for (const [k, v] of Object.entries(vars)) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function TranslationSettingsCard({ settings, loading, onPatchSettings, notify }) {
  const locale = useSyncExternalStore(onLocaleChange, getCurrentLocale, () => "en");

  const trConfig = {
    ...DEFAULT_TRANSLATION_SETTINGS,
    ...(settings?.userMessageTranslation && typeof settings.userMessageTranslation === "object"
      ? settings.userMessageTranslation
      : {}),
  };

  const mode = trConfig.mode === "manual" ? "manual" : "auto";
  const selectedEngine = trConfig.engine || "google_pa";
  const autoFallback = trConfig.autoFallback !== false;
  const savedBenchmarks = Array.isArray(trConfig.benchmarks) ? trConfig.benchmarks : [];

  const [sampleText, setSampleText] = useState(DEFAULT_BENCHMARK_TEXT);
  const [timeoutDraft, setTimeoutDraft] = useState(null);
  const [benchmarking, setBenchmarking] = useState(false);
  const [benchmarkResults, setBenchmarkResults] = useState(null);
  const [lastBenchmarkedAt, setLastBenchmarkedAt] = useState(null);
  const [benchmarkError, setBenchmarkError] = useState("");
  const [cacheStats, setCacheStats] = useState({ count: 0, totalBytes: 0, retentionDays: 30 });
  const [cacheLoading, setCacheLoading] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const timeoutInput = timeoutDraft !== null ? timeoutDraft : String(trConfig.timeoutMs || 6000);

  const effectiveBenchmarks = benchmarkResults || savedBenchmarks;
  const effectiveBenchmarkedAt = lastBenchmarkedAt ?? trConfig.lastBenchmarkedAt ?? null;
  const fastestBench = effectiveBenchmarks.find((b) => b?.success === true) || null;
  const activeAutoEngineId = fastestBench?.id || "google_pa";

  const fetchCacheStats = useCallback(async ({ showSpinner = true } = {}) => {
    if (showSpinner) setCacheLoading(true);
    try {
      const res = await fetch("/api/settings/translation-cache", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setCacheStats(data);
      }
    } catch {
      // Non-fatal
    } finally {
      if (showSpinner) setCacheLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/settings/translation-cache", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data) setCacheStats(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const patchTranslation = (partial, labelKey = "Failed to update translator settings") => {
    const nextConfig = {
      ...trConfig,
      ...partial,
      providerEnabled: trConfig.providerEnabled || {},
    };
    return onPatchSettings({ userMessageTranslation: nextConfig }, translate(labelKey));
  };

  const handleTimeoutBlur = () => {
    const num = Number(timeoutInput);
    setTimeoutDraft(null);
    if (!Number.isFinite(num)) return;
    const clamped = Math.max(1000, Math.min(30000, Math.floor(num)));
    if (clamped !== (trConfig.timeoutMs || 6000)) {
      patchTranslation({ timeoutMs: clamped }, "Failed to update translator timeout");
    }
  };

  const handleRunBenchmark = async () => {
    if (benchmarking) return;
    setBenchmarking(true);
    setBenchmarkError("");
    try {
      const res = await fetch("/api/settings/translation-benchmark", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: sampleText.trim() || DEFAULT_BENCHMARK_TEXT,
          targetLang: "en",
          timeoutMs: Math.max(1000, Math.min(15000, Number(timeoutInput) || 5000)),
          save: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || translate("Benchmark failed"));
      const results = Array.isArray(data.results) ? data.results : [];
      const benchTs = data.lastBenchmarkedAt ?? null;
      setBenchmarkResults(results);
      setLastBenchmarkedAt(benchTs);
      await patchTranslation(
        {
          benchmarks: results,
          lastBenchmarkedAt: benchTs,
        },
        "Failed to save benchmark results"
      );
      if (data.fastestEngine) {
        const best = results.find((r) => r.id === data.fastestEngine);
        notify?.success?.(
          formatI18n("Fastest engine: {engine} ({ms}ms)", {
            engine: FREE_ENGINE_NAMES[data.fastestEngine] || data.fastestEngine,
            ms: best?.latencyMs ?? 0,
          })
        );
      } else {
        notify?.error?.(translate("No translation engine succeeded during benchmark"));
      }
    } catch (err) {
      setBenchmarkError(err?.message || translate("Benchmark failed"));
    } finally {
      setBenchmarking(false);
    }
  };

  const handleClearCacheConfirm = async () => {
    setConfirmClearOpen(false);
    setClearingCache(true);
    try {
      const res = await fetch("/api/settings/translation-cache", { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || translate("Failed to clear translation cache"));
      }
      const data = await res.json();
      setCacheStats({
        count: data.count ?? 0,
        totalBytes: data.totalBytes ?? 0,
        retentionDays: data.retentionDays ?? 30,
      });
      notify?.success?.(translate("Translation cache cleared"));
    } catch (err) {
      notify?.error?.(err?.message || translate("Failed to clear translation cache"));
    } finally {
      setClearingCache(false);
    }
  };

  const engineOptions = FREE_ENGINES.map((eng) => {
    const bench = effectiveBenchmarks.find((b) => b.id === eng.id);
    const suffix = bench
      ? bench.success
        ? ` (${bench.latencyMs}ms)`
        : ` (${translate("error")})`
      : "";
    return {
      value: eng.id,
      label: `${eng.name}${suffix}`,
    };
  });

  return (
    <Card>
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-indigo-500/10 text-indigo-500 shrink-0">
            <span className="material-symbols-outlined text-[20px]">translate</span>
          </div>
          <div className="min-w-0">
            <h3 className="text-base sm:text-lg font-semibold">User Message Translator</h3>
            <p className="text-xs sm:text-sm text-text-muted">
              Translate non-English user prompts to English on enabled custom providers or models
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        {/* Mode selection: Auto lowest-latency vs Manual */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-medium text-sm sm:text-base">Engine Selection Mode</p>
            <p className="text-xs sm:text-sm text-text-muted">
              Auto selects the fastest healthy free engine from latency benchmark results
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              size="sm"
              variant={mode === "auto" ? "primary" : "secondary"}
              icon="bolt"
              disabled={loading}
              onClick={() => patchTranslation({ mode: "auto" })}
            >
              Auto (Fastest)
            </Button>
            <Button
              size="sm"
              variant={mode === "manual" ? "primary" : "secondary"}
              disabled={loading}
              onClick={() => patchTranslation({ mode: "manual" })}
            >
              Manual
            </Button>
          </div>
        </div>

        {/* Active / Manual Engine Picker */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-border/50">
          <div className="min-w-0 flex-1">
            <p className="font-medium text-sm sm:text-base" data-i18n-skip="true">
              {translate(mode === "auto" ? "Selected Auto Engine" : "Primary Engine")}
            </p>
            <p className="text-xs sm:text-sm text-text-muted" data-i18n-skip="true">
              {mode === "auto"
                ? fastestBench
                  ? formatI18n("Currently using {engine} ({ms}ms)", {
                      engine: FREE_ENGINE_NAMES[activeAutoEngineId] || activeAutoEngineId,
                      ms: fastestBench.latencyMs,
                    })
                  : formatI18n("Defaulting to {engine} — run latency test below to measure fastest engine", {
                      engine: FREE_ENGINE_NAMES[activeAutoEngineId] || activeAutoEngineId,
                    })
                : formatI18n("Using {engine} as primary engine", {
                    engine: FREE_ENGINE_NAMES[selectedEngine] || selectedEngine,
                  })}
            </p>
          </div>
          <div className="w-full sm:w-64 shrink-0">
            <Select
              aria-label={translate("Translation Engine")}
              value={mode === "auto" ? activeAutoEngineId : selectedEngine}
              disabled={loading || mode === "auto"}
              onChange={(e) => patchTranslation({ mode: "manual", engine: e.target.value })}
              options={engineOptions}
            />
          </div>
        </div>

        {/* Auto-Fallback Toggle */}
        <div className="flex items-start sm:items-center justify-between gap-4 pt-3 border-t border-border/50">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm sm:text-base">Auto Fallback on Error</p>
            <p className="text-xs sm:text-sm text-text-muted">
              Automatically switch to the next fastest engine if the primary fails, times out, or hits a rate limit
            </p>
          </div>
          <Toggle
            checked={autoFallback}
            disabled={loading}
            onChange={(val) => patchTranslation({ autoFallback: val })}
          />
        </div>

        {/* Per-request Timeout */}
        <div className="flex items-center justify-between gap-4 pt-3 border-t border-border/50">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm sm:text-base">Engine Timeout (ms)</p>
            <p className="text-xs sm:text-sm text-text-muted">
              Per-engine network timeout before failing over or keeping original text (1000–30000 ms)
            </p>
          </div>
          <Input
            type="number"
            min={1000}
            max={30000}
            step={500}
            value={timeoutInput}
            disabled={loading}
            onChange={(e) => setTimeoutDraft(e.target.value)}
            onBlur={handleTimeoutBlur}
            className="w-24 text-center"
          />
        </div>

        {/* Latency Benchmark Tester (all 10 engines) */}
        <div className="pt-3 border-t border-border/50 flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <p className="font-medium text-sm sm:text-base" data-i18n-skip="true">
                {formatI18n("Engine Latency Benchmark ({count} Free Engines)", {
                  count: FREE_ENGINES.length,
                })}
              </p>
              <p className="text-xs text-text-muted" data-i18n-skip="true">
                {translate("Tests all engines in parallel to measure real response latency and output quality")}
                {effectiveBenchmarkedAt
                  ? ` · ${formatI18n("Last tested: {time}", {
                      time: new Date(effectiveBenchmarkedAt).toLocaleString(
                        locale === "vi" ? "vi-VN" : undefined
                      ),
                    })}`
                  : ""}
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="speed"
              loading={benchmarking}
              disabled={loading || benchmarking}
              onClick={handleRunBenchmark}
              className="shrink-0"
            >
              {translate(benchmarking ? "Testing..." : "Test Latency")}
            </Button>
          </div>

          <Input
            aria-label="Benchmark sample text"
            value={sampleText}
            onChange={(e) => setSampleText(e.target.value)}
            placeholder={DEFAULT_BENCHMARK_TEXT}
            disabled={loading || benchmarking}
          />

          {benchmarkError && (
            <p className="text-xs text-red-500 flex items-center gap-1">
              <span className="material-symbols-outlined text-[14px]">error</span>
              {benchmarkError}
            </p>
          )}

          {effectiveBenchmarks.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-border/60">
              <table className="w-full text-left text-xs">
                <thead className="bg-sidebar/70 text-text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">#</th>
                    <th className="px-3 py-2 font-medium">Engine</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Latency</th>
                    <th className="px-3 py-2 font-medium">Sample Output / Error</th>
                    <th className="px-3 py-2 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {effectiveBenchmarks.map((row, idx) => {
                    const isFastest = row.success && fastestBench?.id === row.id;
                    const isManualSelected = mode === "manual" && selectedEngine === row.id;
                    const latencyColor = !row.success
                      ? "text-text-muted"
                      : row.latencyMs < 500
                        ? "text-emerald-600 dark:text-emerald-400"
                        : row.latencyMs < 1500
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-orange-600 dark:text-orange-400";

                    return (
                      <tr key={row.id} className="hover:bg-sidebar/30">
                        <td className="px-3 py-2 text-text-muted">{idx + 1}</td>
                        <td className="px-3 py-2 font-medium whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span>{FREE_ENGINE_NAMES[row.id] || row.name || row.id}</span>
                            {isFastest && mode === "auto" && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                Auto Active
                              </span>
                            )}
                            {isManualSelected && (
                              <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                Selected
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {row.success ? (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <span className="material-symbols-outlined text-[14px]">check_circle</span>
                              OK
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-red-500">
                              <span className="material-symbols-outlined text-[14px]">error</span>
                              Failed
                            </span>
                          )}
                        </td>
                        <td className={`px-3 py-2 font-mono whitespace-nowrap ${latencyColor}`}>
                          {row.latencyMs}ms
                        </td>
                        <td className="px-3 py-2 max-w-[320px] truncate" title={row.success ? row.sample : (row.error || "")}>
                          {row.success ? (
                            <span className="text-text-main">{row.sample}</span>
                          ) : (
                            <span className="text-red-500/90">{row.error || "Unknown error"}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <button
                            type="button"
                            disabled={!row.success || isManualSelected}
                            onClick={() => patchTranslation({ mode: "manual", engine: row.id })}
                            className="rounded px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            {isManualSelected ? "Active" : "Use"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 30-day Translation Cache Stats & Clear */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-border/50">
          <div className="min-w-0">
            <p className="font-medium text-sm sm:text-base" data-i18n-skip="true">
              {formatI18n("Translation Cache ({days}-Day TTL)", {
                days: cacheStats.retentionDays || 30,
              })}
            </p>
            <p className="text-xs sm:text-sm text-text-muted" data-i18n-skip="true">
              {cacheLoading
                ? translate("Loading cache stats...")
                : formatI18n(
                    cacheStats.count === 1
                      ? "{count} cached segment ({size}) · Preserves exact translations for LLM prompt-cache hits"
                      : "{count} cached segments ({size}) · Preserves exact translations for LLM prompt-cache hits",
                    {
                      count: cacheStats.count,
                      size: formatBytes(cacheStats.totalBytes),
                    }
                  )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              disabled={cacheLoading}
              onClick={() => fetchCacheStats()}
            >
              Refresh
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon="delete_sweep"
              loading={clearingCache}
              disabled={clearingCache || cacheStats.count === 0}
              onClick={() => setConfirmClearOpen(true)}
            >
              Clear Cache
            </Button>
          </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={confirmClearOpen}
        onClose={() => setConfirmClearOpen(false)}
        onConfirm={handleClearCacheConfirm}
        title={translate("Clear Translation Cache")}
        message={translate("Delete all cached user message translations? Future requests will re-translate non-English prompts and may temporarily miss upstream prompt caches.")}
        confirmText={translate("Clear Cache")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={clearingCache}
      />
    </Card>
  );
}

TranslationSettingsCard.propTypes = {
  settings: PropTypes.object,
  loading: PropTypes.bool,
  onPatchSettings: PropTypes.func.isRequired,
  notify: PropTypes.object,
};
