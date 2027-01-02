export const GEMINI_COMPAT_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Normalize a user-supplied Gemini-compatible base URL:
 * accepts bare host ("https://api.pirten.com"), "/v1" ("https://api.pirten.com/v1"),
 * "/v1beta", "/v1beta/models", or full ":generateContent" URLs and normalizes to ".../v1beta".
 */
export function resolveGeminiCompatibleBaseUrl(baseUrl = GEMINI_COMPAT_BASE) {
  let normalized = String(baseUrl || GEMINI_COMPAT_BASE).trim().replace(/\/+$/, "");
  if (!normalized) normalized = GEMINI_COMPAT_BASE;
  normalized = normalized.replace(/\/models\/[^/]+:(?:stream)?generateContent(?:\?.*)?$/i, "");
  normalized = normalized.replace(/\/models$/i, "");
  if (/\/v1(?:beta|alpha)$/i.test(normalized)) return normalized;
  if (/\/v1$/i.test(normalized)) return normalized.replace(/\/v1$/i, "/v1beta");
  return `${normalized}/v1beta`;
}

export function buildGeminiCompatibleUrl(baseUrl, model, stream = true) {
  const v1betaBase = resolveGeminiCompatibleBaseUrl(baseUrl);
  const cleanModel = String(model || "").trim().replace(/^models\//i, "");
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return `${v1betaBase}/models/${cleanModel}:${action}`;
}

export function buildGeminiCompatibleModelsUrl(baseUrl) {
  return `${resolveGeminiCompatibleBaseUrl(baseUrl)}/models`;
}
