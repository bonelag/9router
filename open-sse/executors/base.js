import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { applyCustomHeaders } from "../utils/customHeaders.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE, GEMINI_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType, buildGeminiCompatibleUrl } from "../services/provider.js";
import { retryTokenRateLimitResponse } from "../services/tokenRateLimitRetry.js";

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const apiType = resolveOpenAICompatibleApiType(this.provider, credentials);
      if (apiType === "gemini") {
        const baseUrl = credentials?.providerSpecificData?.baseUrl || GEMINI_COMPAT_BASE;
        return buildGeminiCompatibleUrl(baseUrl, model, stream);
      }
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = apiType === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else if (
      this.provider?.startsWith?.("openai-compatible-") &&
      resolveOpenAICompatibleApiType(this.provider, credentials) === "gemini"
    ) {
      if (credentials.apiKey) {
        headers["x-goog-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    // Merge custom headers if enabled for dynamic compatible providers
    applyCustomHeaders(headers, credentials?.providerSpecificData);

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, providerOverrides = null, directFetch = null }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const forceFreshSocketByUrl = {};
    const connectTimeoutErrors = new WeakSet();

    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry via retryConfig[statusKey]. Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    const tryRetry = async (urlIndex, statusKey, reason, response = null) => {
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts) return false;
      // Hook: subclass may derive delay from the response (headers/body). null → skip retry, use fallback.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const headers = this.buildHeaders(credentials, stream, url, model, transformedBody);
      // User per-provider override wins over registry headers (blocked names filtered at the API)
      if (providerOverrides?.headers) Object.assign(headers, providerOverrides.headers);

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      // Subclass may answer locally instead of sending (e.g. a request the upstream
      // already refused recently — same answer, zero upstream calls).
      if (this.beforeUpstreamFetch) {
        const local = await this.beforeUpstreamFetch(transformedBody, { model, body, stream, credentials, url });
        if (local) return { response: local, url, headers, transformedBody };
      }

      const timeoutMs = this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;

      try {
        const bodyStr = JSON.stringify(transformedBody);
        const effectiveProxyOptions = forceFreshSocketByUrl[urlIndex]
          ? { ...(proxyOptions || {}), forceFreshSocket: true }
          : proxyOptions;
        const sendExact = async () => {
          // Each replay gets its own connect timeout while preserving the exact
          // URL, headers, serialized body, direct transport, and proxy selection.
          const connectCtrl = new AbortController();
          const connectTimer = setTimeout(() => {
            connectCtrl.abort(new Error(`Upstream did not send response headers within ${timeoutMs} ms`));
          }, timeoutMs);
          const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;
          const fetchT0 = Date.now();
          dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | connectTimeout=${timeoutMs}ms`);
          try {
            const fetched = await proxyAwareFetch(url, {
              method: "POST",
              headers,
              body: bodyStr,
              signal: mergedSignal,
              bypassNextjsFetch: true,
              // Protocol adapters that need their own transport (opencode's TLS
              // fingerprint) override the direct path; proxies still take priority.
              ...(directFetch ? { directFetch } : {}),
            }, effectiveProxyOptions);
            const ct = fetched.headers?.get?.("content-type") || "";
            const cl = fetched.headers?.get?.("content-length") || "?";
            dbg("FETCH", `${this.provider.toUpperCase()} ← ${fetched.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);
            return fetched;
          } catch (error) {
            const isConnectTimeout = connectCtrl.signal.aborted && mergedSignal.reason === connectCtrl.signal.reason;
            if (isConnectTimeout) {
              error = connectCtrl.signal.reason;
              if (error && typeof error === "object") connectTimeoutErrors.add(error);
            } else if (connectCtrl.signal.aborted && error?.name === "AbortError" && error && typeof error === "object") {
              connectTimeoutErrors.add(error);
            }
            throw error;
          } finally {
            clearTimeout(connectTimer);
          }
        };

        const rateLimitResult = await retryTokenRateLimitResponse({
          response: await sendExact(),
          resend: sendExact,
          endpoint: url,
          signal,
          log,
        });
        const response = rateLimitResult.response;

        // The exact-message middleware owns this error family. After five
        // same-endpoint retries, do not let status retry/fallback add more calls.
        if (rateLimitResult.exhausted) {
          return { response, url, headers, transformedBody };
        }

        // Subclass may veto any further retry/fallback (e.g. a per-request budget on
        // upstream 429s), in which case this response goes back to the caller as-is.
        const retryAllowed = this.beforeUpstreamRetry
          ? await this.beforeUpstreamRetry(response, { model, body, credentials, urlIndex, transformedBody })
          : true;

        if (retryAllowed && await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) {
          // A 502 from an edge is typically a poisoned keep-alive socket — retry fresh.
          if (response.status === HTTP_STATUS.BAD_GATEWAY) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (retryAllowed && this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          continue;
        }

        return { response, url, headers, transformedBody };
      } catch (error) {
        lastError = error;
        const isConnectTimeout = error && typeof error === "object" && connectTimeoutErrors.has(error);
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isConnectTimeout ? " (connect timeout)" : ""}`);
        // Connect timeout is internal — convert to retryable network error, don't propagate AbortError
        if (error.name === "AbortError" && !isConnectTimeout) throw error;

        // Map network/fetch exceptions to 502 retry config; force a fresh socket on retry
        // so a silently-dropped keep-alive socket is never reused from the pool.
        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${error.message}"`)) {
          forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
