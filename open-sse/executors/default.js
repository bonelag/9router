import { BaseExecutor } from "./base.js";
import { createHash, randomUUID } from "node:crypto";
import { PROVIDERS, PROVIDER_OAUTH } from "../config/providers.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE, GEMINI_COMPAT_BASE, selectAnthropicBeta, mergeAnthropicBeta } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType, buildGeminiCompatibleUrl } from "../services/provider.js";
import { DEFAULT_SAFETY_SETTINGS } from "../translator/formats/gemini.js";
import { OAUTH_ENDPOINTS, buildKimiHeaders, NOUS_ATTRIBUTION, CLAUDE_SYSTEM_PROMPT } from "../config/appConstants.js";
import { buildClineHeaders } from "../shared/clineAuth.js";
import { buildKiroIdentityHeaders } from "../shared/kiroIdentity.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { applyCustomHeaders, isClaudeCodeCustomHeaders } from "../utils/customHeaders.js";
import { injectReasoningContent } from "../utils/reasoningContentInjector.js";
import { stripUnsupportedParams } from "../translator/concerns/paramSupport.js";
import { extractClaudeSessionIdFromUserId, finalizeClaudeRequest, applyClaudeRequestHeaders, isOfficialAnthropicBase, needsClaudeIdentity, ensureClaudeAccountIdentity } from "../utils/claudeCloaking.js";
import { getGeminiLongDecodeHops, withGeminiLongDecode } from "../utils/geminiLongDecode.js";
import { claudeTlsFetch, isClaudeTlsReady, isClaudeTlsCertError, disableClaudeTls } from "../services/claudeTlsClient.js";

// wreq-js drives the proxy tunnel itself, so proxyAwareFetch hands it the resolved proxy URL.
// A cert failure (TLS-inspecting proxy/antivirus) replays once on the native path, which owns the insecure fallback.
const CLAUDE_TLS_DIRECT_FETCH = Object.assign(
  async (url, options, proxyUrl) => {
    try {
      return await claudeTlsFetch(url, options, proxyUrl);
    } catch (error) {
      if (!isClaudeTlsCertError(error)) throw error;
      disableClaudeTls(error.message);
      const { directFetch, proxyUrl: _proxyUrl, ...nativeOptions } = options;
      return proxyAwareFetch(url, nativeOptions, proxyUrl ? { enabled: true, url: proxyUrl } : null);
    }
  },
  { proxyCapable: true }
);

// Auth header descriptors — derived from registry transport.auth, fallback to hardcoded defaults.
const BEARER = { combined: true, header: "Authorization", scheme: "bearer" };
const XAPIKEY = { combined: true, header: "x-api-key", scheme: "raw" };
const AUTH_DESCRIPTORS = Object.fromEntries(
  Object.entries(PROVIDERS)
    .filter(([, t]) => t.auth)
    .map(([id, t]) => [id, t.auth])
);

// Apply a token to a header per scheme (matches legacy: combined always sets, even when undefined).
function setAuth(headers, spec, token) {
  headers[spec.header] = spec.scheme === "bearer" ? `Bearer ${token}` : token;
}

// Resolve auth onto headers from a descriptor.
function applyAuth(headers, desc, credentials) {
  if (desc.combined) {
    // combined providers always set the header (legacy behavior, incl. noAuth → "Bearer undefined")
    setAuth(headers, desc, credentials.apiKey || credentials.accessToken);
    if (desc.anthropicVersion && !headers["anthropic-version"]) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
    return;
  }
  // split apiKey/oauth: set only the matching branch (legacy: anthropic-compatible skips when both absent)
  if (credentials.apiKey) setAuth(headers, desc.apiKey, credentials.apiKey);
  else if (credentials.accessToken) setAuth(headers, desc.oauth, credentials.accessToken);
  if (desc.anthropicVersion && !headers["anthropic-version"]) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
}

// Provider-specific header quirks kept as small hooks (not pure auth).
const HEADER_HOOKS = {
  // CodeBuddy (CN + intl): the gateway runs a channel check per request and
  // rejects anything that does not carry the conversation/request identifiers
  // the official plugin sends. Without them upstream answers
  // 400 {"code":11128,"msg":"request illegal"} with
  // "This call failed channel verification, possibly because it was not sent
  // from an official client" — the request never reaches the model.
  // The same request WITH these headers passes channel verification and gets
  // as far as the real rate limiter (429 / 6004).
  codebuddyHeaders: (h) => {
    const requestId = randomUUID();
    h["X-Request-ID"] = requestId;
    h["X-Conversation-ID"] = randomUUID();
    h["X-Conversation-Request-ID"] = requestId;
    h["X-Conversation-Message-ID"] = requestId;
  },
  // Stable device_id from OAuth connection (CLIProxyAPI KimiTokenStorage.DeviceID)
  kimiHeaders: (h, c) => Object.assign(h, buildKimiHeaders(c?.providerSpecificData?.deviceId)),
  // MiniMax Code (mcode): the placeholder x-api-key rides every request next
  // to the Bearer token, plus per-request session/timezone headers. Static
  // teammates (User-Agent, X-Mavis-Agent-Id) live in the registry transport.
  minimaxHeaders: (h) => {
    h["x-api-key"] = "sk-xxx";
    h["X-Mavis-Timezone-Offset"] = String(new Date().getTimezoneOffset() * -60);
    if (!h["X-Mavis-Session-Id"]) h["X-Mavis-Session-Id"] = randomUUID();
  },
  // Muse: x-api-version only on subscription (minted key) requests — plain
  // Model API keys already work without it
  museHeaders: (h, c) => { if (c?.accessToken && !c?.apiKey) h["x-api-version"] = "1.0.0"; },
  clineHeaders: (h, c) => Object.assign(h, buildClineHeaders(c.apiKey || c.accessToken)),
  kilocodeOrg: (h, c) => { if (c.providerSpecificData?.orgId) h["X-Kilocode-OrganizationID"] = c.providerSpecificData.orgId; },
};

// Config-driven OAuth refresh grants — derived from registry oauth.refresh.
const REFRESH_GRANTS = Object.fromEntries(
  Object.entries(PROVIDER_OAUTH)
    .filter(([, o]) => o.refresh)
    .map(([id, o]) => {
      const tokenUrl = o.tokenUrl;
      const encoding = o.refresh.encoding;
      const extraParams = o.refresh.scope ? { scope: o.refresh.scope } : {};
      return [id, {
        encoding,
        url: () => tokenUrl,
        params: (ex) => id === "gemini"
          ? { client_id: ex.config.clientId, client_secret: ex.config.clientSecret, ...extraParams }
          : { client_id: o.clientId, ...extraParams },
      }];
    })
);

export class DefaultExecutor extends BaseExecutor {
  constructor(provider) {
    super(provider, PROVIDERS[provider] || PROVIDERS.openai);
  }

  // Gemini 4 long decode: a gemini-format request asking for more than one hop's output
  // re-sends the same body with the top-level continuationToken until the model finishes.
  async execute(args) {
    if (needsClaudeIdentity(this.provider, this.config.format, args.credentials)) {
      await ensureClaudeAccountIdentity(args.credentials, args.proxyOptions, args.log);
    }
    if (!args.directFetch && this.usesClaudeCodeWire(args)) {
      args = { ...args, directFetch: CLAUDE_TLS_DIRECT_FETCH };
    }
    const result = await super.execute(args);
    const isGeminiFormat =
      this.config.format === "gemini" ||
      (this.provider?.startsWith?.("openai-compatible-") &&
        resolveOpenAICompatibleApiType(this.provider, args.credentials) === "gemini");
    if (!isGeminiFormat || !result?.response?.ok) return result;
    const maxHops = getGeminiLongDecodeHops(this.provider, args.model, result.transformedBody?.generationConfig, args.stream);
    if (!maxHops) return result;
    const nextHop = async (continuationToken) =>
      (await super.execute({ ...args, body: { ...args.body, continuationToken } })).response;
    return withGeminiLongDecode(result, { stream: args.stream, maxHops, nextHop, signal: args.signal, log: args.log });
  }

  // Claude OAuth to first-party Anthropic rides the Claude Code TLS/header wire once wreq-js is loaded.
  usesClaudeCodeWire({ model, stream, credentials }) {
    if (this.provider !== "claude") return false;
    if (!isOfficialAnthropicBase(this.buildUrl(model, stream, 0, credentials))) return false;
    return isClaudeTlsReady();
  }

  transformRequest(model, body, stream, credentials) {
    let transformed = this.applyJsonSchemaFallback(
      this.applyNousAttribution(model, body, stream, credentials),
      credentials
    );

    if (transformed && typeof transformed === "object") {
      // OpenAI-compatible upstreams (NVIDIA NIM, DeepSeek) reject `stream_options` on
      // non-streaming requests with 400 "Stream options can only be defined when stream=True".
      if (stream !== true && transformed.stream_options !== undefined && transformed.stream !== true) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.stream_options;
      }
      // quirk: some openai-compatible providers reject Anthropic's client_metadata field
      const quirks = this.config?.quirks;
      if (quirks?.dropClientMetadata && transformed.client_metadata !== undefined) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.client_metadata;
      }
      const forceNonEmptyModels = quirks?.forceNonEmptyContentModels;
      const targetModel = transformed.model || model;
      if (Array.isArray(forceNonEmptyModels) && forceNonEmptyModels.includes(targetModel)) {
        if (transformed === body) transformed = { ...transformed };
        const existingKwargs =
          transformed.chat_template_kwargs &&
          typeof transformed.chat_template_kwargs === "object" &&
          !Array.isArray(transformed.chat_template_kwargs)
            ? transformed.chat_template_kwargs
            : {};
        transformed.chat_template_kwargs = {
          ...existingKwargs,
          force_nonempty_content: true,
        };
      }
      stripUnsupportedParams(this.provider, model, transformed);
      if (transformed.reasoning_effort === "none") {
        delete transformed.reasoning_effort;
      }
      // Last-line body sanitizer for third-party Anthropic Messages gateways.
      // Covers passthrough/legacy paths that skip prepareClaudeRequest.
      this.sanitizeAnthropicCompatibleBody(transformed, credentials);
      transformed = this.normalizeOpenAICompatibleResponsesBody(transformed, credentials);
      transformed = this.sanitizeGeminiCompatibleBody(transformed, credentials);
    }

    // Fingerprint work must happen on the final business body: token savers,
    // schema fallbacks and reasoning injection can all reshape it.
    return finalizeClaudeRequest(
      injectReasoningContent({ provider: this.provider, model, body: transformed }),
      this.provider,
      this.config.format,
      credentials
    );
  }

  // Strip first-party-only Claude body fields that agent_router-style gateways
  // reject as content-blocked / invalid params when the baseUrl is not Anthropic.
  sanitizeAnthropicCompatibleBody(body, credentials) {
    if (!this.provider?.startsWith?.("anthropic-compatible-") || !body || typeof body !== "object") {
      return body;
    }
    const baseUrl = credentials?.providerSpecificData?.baseUrl || "";
    const isOfficialAnthropic = baseUrl === "" || baseUrl.includes("api.anthropic.com");
    if (isOfficialAnthropic) return body;

    if (isClaudeCodeCustomHeaders(credentials?.providerSpecificData)) {
      // Node is explicitly configured to identify as Claude Code CLI (e.g. Custom
      // User-Agent: claude-cli/...). Preserve Claude Code identity instead of
      // stripping it, and ensure the Claude Code system prompt & metadata.user_id
      // are present so Claude-Code-only relays accept the request.
      const ccBlock = { type: "text", text: CLAUDE_SYSTEM_PROMPT };
      if (Array.isArray(body.system)) {
        const hasCcPrompt = body.system.some(
          (block) => typeof block?.text === "string" && block.text.includes("You are Claude Code")
        );
        if (!hasCcPrompt) {
          body.system = [ccBlock, ...body.system];
        }
      } else if (typeof body.system === "string" && body.system.trim()) {
        body.system = body.system.includes("You are Claude Code")
          ? [{ type: "text", text: body.system }]
          : [ccBlock, { type: "text", text: body.system }];
      } else {
        body.system = [ccBlock];
      }

      if (!body.metadata?.user_id) {
        const seed = credentials?.apiKey || credentials?.accessToken || this.provider;
        const userHash = createHash("sha256").update(`cc-user:${seed}`).digest("hex");
        body.metadata = {
          ...(body.metadata || {}),
          user_id: `user_${userHash}_account__session_${randomUUID()}`,
        };
      }
      return body;
    }

    // output_config.effort + extended thinking require Anthropic first-party betas.
    // agent_router maps those rejects to content-blocked even for "hi" when Basic Chat
    // (or Claude Code) attaches thinking / reasoning_effort by default.
    delete body.output_config;
    delete body.thinking;
    delete body.reasoning_effort;
    delete body.reasoning;

    // Drop ALL cache_control — extended TTL and even plain ephemeral can trip
    // third-party validators that don't implement prompt caching.
    const stripCacheControl = (obj) => {
      if (obj && typeof obj === "object" && obj.cache_control !== undefined) {
        delete obj.cache_control;
      }
    };
    if (Array.isArray(body.system)) {
      for (const block of body.system) stripCacheControl(block);
      // Drop Claude Code identity spoof — useless without first-party OAuth and
      // some resellers flag it as abuse.
      body.system = body.system.filter(
        (block) => !(typeof block?.text === "string" && block.text.includes("You are Claude Code"))
      );
      if (body.system.length === 0) delete body.system;
    }
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (Array.isArray(msg?.content)) {
          // Drop thinking/redacted_thinking blocks from history — gateways that
          // reject request-level thinking also reject history thinking blocks.
          msg.content = msg.content.filter(
            (block) => block?.type !== "thinking" && block?.type !== "redacted_thinking"
          );
          for (const block of msg.content) stripCacheControl(block);
          // If an assistant message became empty after stripping, leave a single
          // space so the messages API doesn't reject empty content.
          if (msg.role === "assistant" && msg.content.length === 0) {
            msg.content = [{ type: "text", text: " " }];
          }
        }
      }
    }
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools) stripCacheControl(tool);
    }

    // metadata.user_id (Claude Code fingerprint) is first-party-only.
    if (body.metadata) delete body.metadata;

    return body;
  }

  // Many third-party OpenAI-compatible /responses relays (e.g. New-API/Agent Router)
  // drop or ignore top-level `instructions` on non-OpenAI upstream channels while
  // reliably honoring a leading role=system message inside `input[]`.
  normalizeOpenAICompatibleResponsesBody(body, credentials) {
    if (
      !this.provider?.startsWith?.("openai-compatible-") ||
      !body ||
      typeof body !== "object" ||
      resolveOpenAICompatibleApiType(this.provider, credentials) !== "responses" ||
      body.previous_response_id ||
      body.conversation
    ) {
      return body;
    }

    const baseUrl = String(credentials?.providerSpecificData?.baseUrl || "").toLowerCase();
    if (baseUrl.includes("api.openai.com")) return body;

    const rawInstructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
    if (!rawInstructions) return body;

    let input;
    if (Array.isArray(body.input)) {
      input = body.input.map((item) => (
        item && typeof item === "object"
          ? {
              ...item,
              ...(Array.isArray(item.content)
                ? { content: item.content.map((part) => (part && typeof part === "object" ? { ...part } : part)) }
                : {}),
            }
          : item
      ));
    } else if (typeof body.input === "string") {
      input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }];
    } else {
      return body;
    }

    const existingIdx = input.findIndex(
      (item) =>
        item &&
        (item.type === "message" || !item.type) &&
        (item.role === "system" || item.role === "developer")
    );

    if (existingIdx >= 0) {
      const target = input[existingIdx];
      if (typeof target.content === "string") {
        if (!target.content.includes(rawInstructions)) {
          target.content = target.content.trim()
            ? `${rawInstructions}\n\n${target.content}`
            : rawInstructions;
        }
      } else if (Array.isArray(target.content)) {
        const alreadyPresent = target.content.some(
          (part) => typeof part?.text === "string" && part.text.includes(rawInstructions)
        );
        if (!alreadyPresent) {
          target.content.unshift({ type: "input_text", text: rawInstructions });
        }
      } else {
        target.content = [{ type: "input_text", text: rawInstructions }];
      }
    } else {
      input.unshift({
        type: "message",
        role: "system",
        content: [{ type: "input_text", text: rawInstructions }],
      });
    }

    const next = { ...body, input };
    delete next.instructions;
    return next;
  }

  applyNousAttribution(model, body, stream, credentials) {
    if (!this.provider?.startsWith?.("openai-compatible-") || !credentials?.apiKey
      || !body || typeof body !== "object" || Array.isArray(body)
      || (body.tags != null && !Array.isArray(body.tags))) return body;

    try {
      const url = new URL(this.buildUrl(model, stream, 0, credentials));
      if (url.protocol !== "https:" || url.hostname !== NOUS_ATTRIBUTION.hostname
        || url.pathname !== NOUS_ATTRIBUTION.chatCompletionsPath) return body;
    } catch {
      return body;
    }

    let tags = Array.isArray(body.tags) ? [...body.tags] : [];
    for (const fallback of NOUS_ATTRIBUTION.tags) {
      const prefix = fallback.slice(0, fallback.indexOf("=") + 1);
      // Empty attribution values do not satisfy the upstream requirement.
      tags = tags.filter((tag) => typeof tag !== "string" || !tag.startsWith(prefix) || tag.slice(prefix.length).trim());
      if (!tags.some((tag) => typeof tag === "string" && tag.startsWith(prefix))) tags.push(fallback);
    }
    return { ...body, tags: [...new Set(tags)] };
  }

  // Sanitize Gemini-format requests sent through openai-compatible-* nodes with apiType="gemini":
  // - Official Gemini REST API rejects top-level `model` (model is in URL).
  // - Strict relays (e.g. api.pirten.com) reject auto-injected safetySettings with threshold="OFF".
  // - Empty `generationConfig: {}` is stripped so minimal payloads stay clean.
  sanitizeGeminiCompatibleBody(body, credentials) {
    if (
      !this.provider?.startsWith?.("openai-compatible-") ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      resolveOpenAICompatibleApiType(this.provider, credentials) !== "gemini"
    ) {
      return body;
    }

    const next = { ...body };
    delete next.model;

    if (
      next.safetySettings === DEFAULT_SAFETY_SETTINGS ||
      (Array.isArray(next.safetySettings) &&
        next.safetySettings.length > 0 &&
        next.safetySettings.every((s) => s?.threshold === "OFF"))
    ) {
      delete next.safetySettings;
    }

    if (
      next.generationConfig &&
      typeof next.generationConfig === "object" &&
      !Array.isArray(next.generationConfig) &&
      Object.keys(next.generationConfig).length === 0
    ) {
      delete next.generationConfig;
    }

    return next;
  }

  // Fallback json_schema → json_object for openai-compatible providers without native Structured Output.
  applyJsonSchemaFallback(body, credentials = null) {
    if (!this.provider?.startsWith?.("openai-compatible-")) return body;
    if (resolveOpenAICompatibleApiType(this.provider, credentials) === "gemini" || Array.isArray(body?.contents)) {
      return body;
    }
    const rf = body?.response_format;
    if (rf?.type !== "json_schema" || !rf.json_schema?.schema) return body;

    const schemaJson = JSON.stringify(rf.json_schema.schema, null, 2);
    const prompt = `You must respond with valid JSON that strictly follows this JSON schema:\n\`\`\`json\n${schemaJson}\n\`\`\`\nRespond ONLY with the JSON object, no other text.`;

    const messages = Array.isArray(body.messages) ? body.messages.map(m => ({ ...m })) : [];
    const sys = messages.find(m => m.role === "system");
    if (sys) {
      if (typeof sys.content === "string") sys.content = `${sys.content}\n\n${prompt}`;
      else if (Array.isArray(sys.content)) sys.content.push({ type: "text", text: `\n\n${prompt}` });
    } else {
      messages.unshift({ role: "system", content: prompt });
    }
    return { ...body, messages, response_format: { type: "json_object" } };
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    // Runtime transport (multi-endpoint providers): use the sourceFormat-matched endpoint
    const rt = credentials?.runtimeTransport;
    if (rt?.baseUrl) {
      return rt.urlSuffix ? `${rt.baseUrl}${rt.urlSuffix}` : rt.baseUrl;
    }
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
    // Never route a removed provider's saved credentials to the default upstream.
    if (!Object.hasOwn(PROVIDERS, this.provider)) throw new Error("Unsupported provider");
    // gemini-format: build :streamGenerateContent / :generateContent path
    if (this.config.format === "gemini") {
      return `${this.config.baseUrl}/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    }
    // urlSuffix (e.g. ?beta=true) declared per-provider in registry
    if (this.config.urlSuffix) {
      return `${this.config.baseUrl}${this.config.urlSuffix}`;
    }
    const url = this.config.baseUrl;
    if (url?.includes("{accountId}")) {
      const accountId = credentials?.providerSpecificData?.accountId;
      if (!accountId) throw new Error(`${this.provider} requires accountId in providerSpecificData`);
      return url.replace("{accountId}", accountId);
    }
    return url;
  }

  // Fallback descriptor for providers without an explicit entry in AUTH_DESCRIPTORS.
  resolveAuthDescriptor(credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-") && resolveOpenAICompatibleApiType(this.provider, credentials) === "gemini") {
      return { apiKey: { header: "x-goog-api-key", scheme: "raw" }, oauth: { header: "Authorization", scheme: "bearer" } };
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      return { apiKey: { header: "x-api-key", scheme: "raw" }, oauth: { header: "Authorization", scheme: "bearer" }, anthropicVersion: true };
    }
    if (this.config?.format === "claude") {
      return { ...XAPIKEY, anthropicVersion: true };
    }
    return BEARER;
  }

  buildHeaders(credentials, stream = true, url, model, body = null) {
    const rt = credentials?.runtimeTransport;
    const headers = { "Content-Type": "application/json", ...(rt ? rt.headers : this.config.headers) };
    const desc = rt?.auth || AUTH_DESCRIPTORS[this.provider] || this.resolveAuthDescriptor(credentials);
    // Hooks run BEFORE auth so dynamic overlays can't clobber the token.
    for (const hook of desc.hooks || []) HEADER_HOOKS[hook]?.(headers, credentials);
    applyAuth(headers, desc, credentials);

    // anthropic-compatible-* nodes serving a real Claude model sit in front of
    // Anthropic itself (a rotating multi-account proxy, a corporate gateway),
    // so the request needs the same beta flags the `claude` provider sends:
    // without `context-management-2025-06-27` upstream rejects the
    // `context_management` block Claude Code puts in every request with
    // "context_management: Extra inputs are not permitted" (HTTP 400), and the
    // combo silently falls through to the next model. The model id gates this:
    // a node fronting Kimi or GLM answers on its own ids and never matches, so
    // gateways that would choke on unknown beta flags are left untouched.
    const clientBeta = credentials?.rawHeaders?.["anthropic-beta"];
    if (this.provider === "anthropic" && clientBeta) {
      headers["Anthropic-Beta"] = mergeAnthropicBeta(headers["Anthropic-Beta"], clientBeta);
    } else {
      applyClaudeRequestHeaders(headers, this.provider, model, body, credentials);
    }

    // Claude OAuth: align x-claude-code-session-id with metadata.user_id.session_id if missing
    if (this.provider === "claude" && !headers["x-claude-code-session-id"]) {
      const token = credentials?.accessToken || credentials?.apiKey || "";
      if (token.includes("sk-ant-oat")) {
        const sid = extractClaudeSessionIdFromUserId(body?.metadata?.user_id);
        if (sid) headers["x-claude-code-session-id"] = sid;
      }
    }

    // Strip first-party Claude Code identity headers for non-Anthropic anthropic-compatible upstreams
    // unless the user explicitly configured Claude Code CLI custom headers.
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
      const isOfficialAnthropic = isOfficialAnthropicBase(baseUrl);
      const isClaudeCodeClient = isClaudeCodeCustomHeaders(credentials?.providerSpecificData);
      if (!isOfficialAnthropic) {
        // Some third-party Anthropic-compatible gateways require Bearer auth in
        // addition to x-api-key. Send both (x-api-key already set above) so
        // gateways that read either header succeed.
        if (credentials.apiKey && !headers["Authorization"]) {
          headers["Authorization"] = `Bearer ${credentials.apiKey}`;
        }
        if (isClaudeCodeClient) {
          if (!headers["x-app"] && !headers["X-App"]) {
            headers["x-app"] = "cli";
          }
          if (!headers["anthropic-beta"] && !headers["Anthropic-Beta"]) {
            const beta = selectAnthropicBeta(model, body);
            if (beta) headers["Anthropic-Beta"] = beta;
          }
        } else {
          delete headers["anthropic-dangerous-direct-browser-access"];
          delete headers["Anthropic-Dangerous-Direct-Browser-Access"];
          delete headers["x-app"];
          delete headers["X-App"];
          // Drop ALL Anthropic-Beta flags for third-party gateways. These are Anthropic
          // first-party betas (claude-code, interleaved-thinking, effort, …) the reseller
          // doesn't implement; some reject the request outright once a beta feature is
          // actually exercised (e.g. extended thinking → "content-blocked"). A plain
          // request without beta headers is the safe common denominator. Official
          // api.anthropic.com is exempted above (isOfficialAnthropic).
          delete headers["anthropic-beta"];
          delete headers["Anthropic-Beta"];
        }
      }
    }

    // User-defined custom headers win over everything above (auth, identity
    // stripping, etc.) — applied last so e.g. a custom user-agent sticks.
    applyCustomHeaders(headers, credentials?.providerSpecificData);

    // Claude Code sends application/json even for streaming; Anthropic picks SSE
    // from the body. Keep any provider-specific Accept set above.
    if (stream && !headers["Accept"] && !headers["accept"]) headers["Accept"] = "text/event-stream";
    return headers;
  }

  // Generic OAuth refresh for the common {grant_type, refresh_token, client_id[, ...]} shape.
  // grant = REFRESH_GRANTS[provider]; client creds resolved from PROVIDERS or this.config.
  refreshFromGrant(credentials, proxyOptions) {
    const grant = REFRESH_GRANTS[this.provider];
    const params = { grant_type: "refresh_token", refresh_token: credentials.refreshToken, ...grant.params(this) };
    return grant.encoding === "json"
      ? this.refreshWithJSON(grant.url(), params, proxyOptions)
      : this.refreshWithForm(grant.url(), params, proxyOptions);
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    const refreshers = {
      claude: () => this.refreshFromGrant(credentials, proxyOptions),
      codex: () => this.refreshFromGrant(credentials, proxyOptions),
      iflow: () => this.refreshIflow(credentials.refreshToken, proxyOptions),
      gemini: () => this.refreshFromGrant(credentials, proxyOptions),
      kiro: () => this.refreshKiro(credentials.refreshToken, proxyOptions),
      cline: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      clinepass: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      kimi: () => this.refreshKimi(credentials, proxyOptions),
      "kimi-coding": () => this.refreshKimi(credentials, proxyOptions),
      kilocode: () => this.refreshKilocode(credentials.refreshToken, proxyOptions),
      // Console device grant is JSON, declared by oauth.refresh.encoding
      "opencode-go": () => this.refreshFromGrant(credentials, proxyOptions),
      "opencode-zen": () => this.refreshFromGrant(credentials, proxyOptions)
    };

    const refresher = refreshers[this.provider];
    if (!refresher) return null;

    try {
      const result = await refresher();
      if (result) log?.info?.("TOKEN", `${this.provider} refreshed`);
      return result;
    } catch (error) {
      log?.error?.("TOKEN", `${this.provider} refresh error: ${error.message}`);
      return null;
    }
  }

  async refreshWithJSON(url, body, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || body.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshWithForm(url, params, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: new URLSearchParams(params)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || params.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshIflow(refreshToken, proxyOptions = null) {
    const basicAuth = btoa(`${PROVIDERS.iflow.clientId}:${PROVIDERS.iflow.clientSecret}`);
    const response = await proxyAwareFetch(OAUTH_ENDPOINTS.iflow.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "Authorization": `Basic ${basicAuth}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: PROVIDERS.iflow.clientId, client_secret: PROVIDERS.iflow.clientSecret })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKiro(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.kiro.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", ...buildKiroIdentityHeaders({ refreshToken }) },
      body: JSON.stringify({ refreshToken })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || refreshToken, expiresIn: tokens.expiresIn };
  }

  async refreshCline(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.cline.refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ refreshToken, grantType: "refresh_token", clientType: "extension" })
    }, proxyOptions);
    if (!response.ok) return null;
    const payload = await response.json();
    const data = payload?.data || payload;
    const expiresAtIso = data?.expiresAt;
    const expiresIn = expiresAtIso ? Math.max(1, Math.floor((new Date(expiresAtIso).getTime() - Date.now()) / 1000)) : undefined;
    let accessToken = data?.accessToken;
    if (accessToken && !accessToken.startsWith("workos:")) {
      accessToken = `workos:${accessToken}`;
    }
    return { accessToken, refreshToken: data?.refreshToken || refreshToken, expiresIn };
  }

  // CLIProxyAPI DeviceFlowClient.RefreshToken — form body + X-Msh-* headers + stable device_id
  async refreshKimi(credentials, proxyOptions = null) {
    const refreshToken = credentials.refreshToken;
    const cfg = PROVIDERS.kimi || PROVIDERS["kimi-coding"];
    if (!cfg?.refreshUrl || !cfg?.clientId) return null;
    const kimiHeaders = buildKimiHeaders(credentials?.providerSpecificData?.deviceId);
    const response = await proxyAwareFetch(cfg.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        ...kimiHeaders
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKilocode(refreshToken, proxyOptions = null) {
    // Kilocode uses device code flow, no refresh token support
    return null;
  }
}

export default DefaultExecutor;
