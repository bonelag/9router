/**
 * Compute effective token-generation duration in milliseconds from a latency object.
 * Prefers decode duration (total - ttft) when both TTFT and total are positive and ttft < total,
 * falling back to total latency for non-streaming / single-chunk requests.
 *
 * @param {{ ttft?: number, total?: number } | null | undefined} latency
 * @returns {number}
 */
export function getGenerationDurationMs(latency) {
  const total = Number(latency?.total) || 0;
  const ttft = Number(latency?.ttft) || 0;
  if (ttft > 0 && total > ttft) {
    return total - ttft;
  }
  return total > 0 ? total : 0;
}

/**
 * Compute output generation speed in tokens per second.
 *
 * @param {number} outputTokens
 * @param {number | { ttft?: number, total?: number } | null | undefined} latencyOrDurationMs
 * @returns {number | null}
 */
export function computeTokenSpeed(outputTokens, latencyOrDurationMs) {
  const out = Number(outputTokens) || 0;
  if (!Number.isFinite(out) || out <= 0) return null;
  const durationMs = typeof latencyOrDurationMs === "number"
    ? latencyOrDurationMs
    : getGenerationDurationMs(latencyOrDurationMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return (out * 1000) / durationMs;
}

/**
 * Format token generation speed for console logs or dashboard tables.
 *
 * @param {number | null | undefined} tokPerSec
 * @param {{ suffix?: string, compact?: boolean }} [options]
 * @returns {string | null}
 */
export function formatTokenSpeed(tokPerSec, { suffix = "tok/s", compact = false } = {}) {
  const value = Number(tokPerSec);
  if (!Number.isFinite(value) || value <= 0) return null;
  const num = value >= 10 ? String(Math.round(value)) : String(Number(value.toFixed(1)));
  return compact ? `${num}${suffix}` : `${num} ${suffix}`;
}
