import crypto from "node:crypto";
import {
  FREE_ENGINES,
  FREE_ENGINES_ORDER,
  FREE_ENGINE_NAMES,
  DEFAULT_BENCHMARK_TEXT,
  DEFAULT_TRANSLATION_SETTINGS,
} from "./translationEnginesMeta.js";

export {
  FREE_ENGINES,
  FREE_ENGINES_ORDER,
  FREE_ENGINE_NAMES,
  DEFAULT_BENCHMARK_TEXT,
  DEFAULT_TRANSLATION_SETTINGS,
};

const CHROME_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36";

const GOOGLE_PA_API_KEY = "AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520";
const MODERNMT_WEB_KEY = "webkey_E3sTuMjpP8Jez49GcYpDVH7r";

const MICROSOFT_PRIVATE_KEY = Buffer.from([
  0xa2, 0x29, 0x3a, 0x3d, 0xd0, 0xdd, 0x32, 0x73, 0x97, 0x7a, 0x64, 0xdb, 0xc2, 0xf3,
  0x27, 0xf5, 0xd7, 0xbf, 0x87, 0xd9, 0x45, 0x9d, 0xf0, 0x5a, 0x09, 0x66, 0xc6, 0x30,
  0xc6, 0x6a, 0xaa, 0x84, 0x9a, 0x41, 0xaa, 0x94, 0x3a, 0xa8, 0xd5, 0x1a, 0x6e, 0x4d,
  0xaa, 0xc9, 0xa3, 0x70, 0x12, 0x35, 0xc7, 0xeb, 0x12, 0xf6, 0xe8, 0x23, 0x07, 0x9e,
  0x47, 0x10, 0x95, 0x91, 0x88, 0x55, 0xd8, 0x17,
]);

const ENGINE_MAX_CHUNK_CHARS = {
  mymemory: 450,
  yandex: 800,
  default: 1500,
};

const BING_TOKEN_TTL_MS = 4 * 60 * 1000;
const ENGINE_COOLDOWN_MS = 60 * 1000;
const ENGINE_RATE_LIMIT_COOLDOWN_MS = 120 * 1000;

const MYMEMORY_ERROR_RE =
  /^(MYMEMORY WARNING|INVALID |PLEASE SELECT TWO DISTINCT|QUERY LENGTH LIMIT)/i;

const DEEPL_DEPRECATED_RE =
  /older version of deepl|please update to the latest version/i;

// Survive HMR in Next.js while remaining cleanly resettable in tests.
const RUNTIME_KEY = "__nineRouterTranslatorRuntime";
function getRuntimeState() {
  if (!globalThis[RUNTIME_KEY]) {
    globalThis[RUNTIME_KEY] = {
      engineHealth: new Map(),
      bingTokensByFetch: new WeakMap(),
    };
  }
  return globalThis[RUNTIME_KEY];
}

export function resetEngineRuntimeState() {
  const state = getRuntimeState();
  state.engineHealth.clear();
  state.bingTokensByFetch = new WeakMap();
}

export function unescapeHtml(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function getTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function encodeRfc3986(str) {
  const bytes = Buffer.from(str, "utf8");
  let out = "";
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      ch === "-" ||
      ch === "_" ||
      ch === "." ||
      ch === "~"
    ) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

export function buildMicrosoftSignature(urlPath, dateStr, guid) {
  const escapedUrl = encodeRfc3986(urlPath);
  const signInput = `MSTranslatorAndroidApp${escapedUrl}${dateStr}${guid}`.toLowerCase();
  const digest = crypto
    .createHmac("sha256", MICROSOFT_PRIVATE_KEY)
    .update(signInput, "utf8")
    .digest("base64");
  return `MSTranslatorAndroidApp::${digest}::${dateStr}::${guid}`;
}

export function buildModernMtVerify(ts, text) {
  const verifySrc = `${MODERNMT_WEB_KEY}#${ts}#${text}`;
  return crypto.createHash("md5").update(verifySrc, "utf8").digest("hex");
}

export function computeDeeplTimestamp(text, nowMs = Date.now()) {
  const countI = [...String(text)].filter((c) => c === "i").length;
  if (countI === 0) return nowMs;
  const modBase = countI + 1;
  return nowMs - (nowMs % modBase) + modBase;
}

function getEffectiveFetch(fetchImpl) {
  return typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
}

async function fetchJson(fetchImpl, url, init, label) {
  const fn = getEffectiveFetch(fetchImpl);
  let resp;
  try {
    resp = await fn(url, init);
  } catch (err) {
    throw new Error(`${label} send error: ${err?.message || String(err)}`);
  }
  if (!resp.ok) {
    const err = new Error(`${label} HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  try {
    return await resp.json();
  } catch (err) {
    throw new Error(`${label} parse error: ${err?.message || String(err)}`);
  }
}

// 1. Google Translate Chrome Internal PA API
export async function translateGooglePa(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const json = await fetchJson(
    options.fetchImpl,
    "https://translate-pa.googleapis.com/v1/translateHtml",
    {
      method: "POST",
      headers: {
        "X-Goog-Api-Key": GOOGLE_PA_API_KEY,
        "Content-Type": "application/json+protobuf",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: JSON.stringify([[[text], "auto", target], "wt_lib"]),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Google PA"
  );
  const raw = json?.[0]?.[0];
  if (typeof raw === "string") {
    const clean = unescapeHtml(raw);
    if (clean.trim()) return clean;
  }
  throw new Error("Google PA empty result");
}

// 2. Microsoft Translator (Mobile App HMAC Signature)
export async function translateMicrosoft(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const lang = target === "zh-CN" ? "zh-Hans" : target === "zh-TW" ? "zh-Hant" : target;
  const urlPath = `api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${lang}`;
  const dateStr = options.dateStr || new Date().toUTCString();
  const guid = options.guid || crypto.randomBytes(16).toString("hex");
  const sig = buildMicrosoftSignature(urlPath, dateStr, guid);

  const json = await fetchJson(
    options.fetchImpl,
    `https://${urlPath}`,
    {
      method: "POST",
      headers: {
        "X-MT-Signature": sig,
        "Content-Type": "application/json",
        "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/UQ1A.240205.004)",
      },
      body: JSON.stringify([{ Text: text }]),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Microsoft"
  );

  const trans = json?.[0]?.translations?.[0]?.text;
  if (typeof trans === "string" && trans.trim()) return trans;
  throw new Error("Microsoft empty result");
}

// 3. ModernMT
export async function translateModernMt(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const tgt = target === "zh-CN" ? "zh-CN" : target === "zh-TW" ? "zh-TW" : target;
  const ts = options.ts ?? Date.now();
  const verify = buildModernMtVerify(ts, text);

  const json = await fetchJson(
    options.fetchImpl,
    "https://webapi.modernmt.com/translate",
    {
      method: "POST",
      headers: {
        Origin: "https://www.modernmt.com",
        Referer: "https://www.modernmt.com/translate",
        "X-Requested-With": "XMLHttpRequest",
        "X-HTTP-Method-Override": "GET",
        "Content-Type": "application/json",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: JSON.stringify({
        q: text,
        source: "",
        target: tgt,
        ts,
        verify,
        hints: "",
        multiline: "true",
      }),
      signal: getTimeoutSignal(timeoutMs),
    },
    "ModernMT"
  );

  const raw = json?.data?.translation;
  if (typeof raw === "string") {
    const clean = unescapeHtml(raw);
    if (clean.trim()) return clean;
  }
  throw new Error("ModernMT empty result");
}

// 4. Bing Web Translator (scraped IID / IG / AbusePreventionHelper + token memoization & retry)
async function getBingCredentials(fetchImpl, timeoutMs, forceRefresh = false) {
  const fn = getEffectiveFetch(fetchImpl);
  const state = getRuntimeState();
  const now = Date.now();
  const cached = state.bingTokensByFetch.get(fn);
  if (!forceRefresh && cached && now - cached.fetchedAt < BING_TOKEN_TTL_MS) {
    return cached;
  }

  let resp;
  try {
    resp = await fn("https://www.bing.com/Translator", {
      method: "GET",
      headers: { "User-Agent": CHROME_USER_AGENT },
      signal: getTimeoutSignal(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Bing host fetch send error: ${err?.message || String(err)}`);
  }
  if (!resp.ok) {
    const err = new Error(`Bing host fetch HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  let html;
  try {
    html = await resp.text();
  } catch (err) {
    throw new Error(`Bing host fetch text error: ${err?.message || String(err)}`);
  }

  const iidMatch = html.match(/data-iid="([^"]+)"/);
  const igMatch = html.match(/IG:"([^"]+)"/);
  const paramsMatch = html.match(/var params_AbusePreventionHelper = (\[[^;]+\]);/);

  const iid = iidMatch?.[1];
  const ig = igMatch?.[1];
  const paramsStr = paramsMatch?.[1];
  if (!iid) throw new Error("Bing IID not found");
  if (!ig) throw new Error("Bing IG not found");
  if (!paramsStr) throw new Error("Bing params not found");

  let parsed;
  try {
    parsed = JSON.parse(paramsStr);
  } catch (err) {
    throw new Error(`Bing params parse error: ${err.message}`);
  }
  const key = parsed?.[0] !== undefined && parsed?.[0] !== null ? String(parsed[0]).replace(/^"|"$/g, "") : "";
  const token = typeof parsed?.[1] === "string" ? parsed[1] : "";
  if (!key || !token) throw new Error("Bing key/token not found");

  const cookies =
    typeof resp?.headers?.getSetCookie === "function"
      ? resp.headers.getSetCookie().map((c) => c.split(";")[0]).filter(Boolean).join("; ")
      : "";
  const creds = { iid, ig, key, token, cookies, fetchedAt: now };
  state.bingTokensByFetch.set(fn, creds);
  return creds;
}

export async function translateBing(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const fn = getEffectiveFetch(options.fetchImpl);
  const lang = target === "zh-CN" ? "zh-Hans" : target === "zh-TW" ? "zh-Hant" : target;

  const attemptTranslate = async (forceRefresh) => {
    const { iid, ig, key, token, cookies } = await getBingCredentials(fn, timeoutMs, forceRefresh);
    const postUrl = `https://www.bing.com/ttranslatev3?isVertical=1&IG=${encodeURIComponent(ig)}&IID=${encodeURIComponent(iid)}`;
    const form = new URLSearchParams({
      text,
      fromLang: "auto-detect",
      to: lang,
      key,
      token,
    });
    const json = await fetchJson(
      fn,
      postUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": CHROME_USER_AGENT,
          Origin: "https://www.bing.com",
          Referer: "https://www.bing.com/translator",
          ...(cookies ? { Cookie: cookies } : {}),
        },
        body: form.toString(),
        signal: getTimeoutSignal(timeoutMs),
      },
      "Bing"
    );
    const trans = json?.[0]?.translations?.[0]?.text;
    if (typeof trans === "string" && trans.trim()) return trans;
    throw new Error("Bing empty result");
  };

  try {
    return await attemptTranslate(false);
  } catch (firstErr) {
    // Only retry if cached token might have gone stale; invalidate and try fresh scrape once.
    const state = getRuntimeState();
    state.bingTokensByFetch.delete(fn);
    // Avoid infinite host fetch if the failure itself came from fetching the host page.
    if (/Bing host fetch|not found/i.test(firstErr.message)) {
      throw firstErr;
    }
    return await attemptTranslate(true);
  }
}

// 5. Google Translate Free (GTX endpoint)
export async function translateGoogleGtx(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t`;
  const form = new URLSearchParams({ q: text });
  const json = await fetchJson(
    options.fetchImpl,
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: form.toString(),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Google GTX"
  );

  let out = "";
  if (Array.isArray(json?.[0])) {
    for (const seg of json[0]) {
      if (typeof seg?.[0] === "string") out += seg[0];
    }
  }
  if (out.trim()) return out;
  throw new Error("Google GTX empty result");
}

// 6. Naver Papago
export async function translatePapago(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const lang = target === "zh-CN" ? "zh-CN" : target === "zh-TW" ? "zh-TW" : target;
  const form = new URLSearchParams({
    dict: "true",
    dictDisplay: "30",
    honorific: "false",
    useGlossary: "false",
    source: "auto",
    target: lang,
    text,
  });
  const json = await fetchJson(
    options.fetchImpl,
    "https://papago.naver.com/api/text/translation",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: form.toString(),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Papago"
  );

  const trans = json?.translatedText;
  if (typeof trans === "string" && trans.trim()) return trans;
  throw new Error("Papago empty result");
}

// 7. Translate.com (two-step: detect source language + translate_mt)
export async function translateTranslateCom(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const detectTimeout = Math.min(4000, timeoutMs);
  const lang = target.startsWith("zh") ? "zh-TW" : target;
  const sample = [...text].slice(0, 300).join("");

  let src = "en";
  try {
    const detectForm = new URLSearchParams({ text_to_translate: sample });
    const detectJson = await fetchJson(
      options.fetchImpl,
      "https://www.translate.com/translator/ajax_lang_auto_detect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": CHROME_USER_AGENT,
        },
        body: detectForm.toString(),
        signal: getTimeoutSignal(detectTimeout),
      },
      "Translate.com detect"
    );
    if (typeof detectJson?.language === "string" && detectJson.language.trim()) {
      src = detectJson.language.trim();
    }
  } catch {
    src = "en";
  }

  const form = new URLSearchParams({
    text_to_translate: text,
    source_lang: src,
    translated_lang: lang,
    use_cache_only: "false",
  });
  const json = await fetchJson(
    options.fetchImpl,
    "https://www.translate.com/translator/translate_mt",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: form.toString(),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Translate.com"
  );

  const raw = json?.translated_text;
  if (typeof raw === "string") {
    const clean = unescapeHtml(raw);
    if (clean.trim()) return clean;
  }
  throw new Error("Translate.com returned empty translation");
}

// 8. Yandex Browser Translator
export async function translateYandex(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const detectTimeout = Math.min(4000, timeoutMs);
  const tgt = target.startsWith("zh") ? "zh" : target;
  const sample = [...text].slice(0, 300).join("");

  let src = "en";
  try {
    const detectUrl = `https://translate.yandex.net/api/v1/tr.json/detect?srv=browser_video_translation&text=${encodeURIComponent(sample)}`;
    const detectJson = await fetchJson(
      options.fetchImpl,
      detectUrl,
      {
        method: "GET",
        signal: getTimeoutSignal(detectTimeout),
      },
      "Yandex detect"
    );
    if (typeof detectJson?.lang === "string" && detectJson.lang.trim()) {
      src = detectJson.lang.trim();
    }
  } catch {
    src = "en";
  }

  const langPair = `${src}-${tgt}`;
  const translateUrl = `https://browser.translate.yandex.net/api/v1/tr.json/translate?srv=browser_video_translation&lang=${encodeURIComponent(langPair)}&text=${encodeURIComponent(text)}`;
  const form = new URLSearchParams({
    maxRetryCount: "2",
    fetchAbortTimeout: "500",
  });
  const json = await fetchJson(
    options.fetchImpl,
    translateUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": CHROME_USER_AGENT,
      },
      body: form.toString(),
      signal: getTimeoutSignal(timeoutMs),
    },
    "Yandex"
  );

  const trans = json?.text?.[0];
  if (typeof trans === "string" && trans.trim()) return trans;
  throw new Error("Yandex empty result");
}

// 9. MyMemory Free API
export async function translateMyMemory(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`Autodetect|${target}`)}`;
  const json = await fetchJson(
    options.fetchImpl,
    url,
    {
      method: "GET",
      signal: getTimeoutSignal(timeoutMs),
    },
    "MyMemory"
  );

  const responseStatus = json?.responseStatus;
  if (responseStatus !== undefined && Number(responseStatus) !== 200) {
    throw new Error(
      `MyMemory status ${responseStatus}: ${json?.responseDetails || "API error"}`
    );
  }

  const raw = json?.responseData?.translatedText;
  if (typeof raw === "string") {
    const clean = unescapeHtml(raw);
    if (!clean.trim()) throw new Error("MyMemory empty result");
    if (MYMEMORY_ERROR_RE.test(clean.trim())) {
      throw new Error(`MyMemory warning: ${clean.trim().slice(0, 120)}`);
    }
    return clean;
  }
  throw new Error("MyMemory empty result");
}

// 10. DeepL (Web JSON-RPC endpoint)
export async function translateDeepL(text, target = "en", options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000;
  const tgt = (
    target === "zh-CN" ? "ZH-HANS" : target === "zh-TW" ? "ZH-HANT" : target
  ).toUpperCase();

  const reqId = 8350000 * 1000;
  const ts = computeDeeplTimestamp(text, options.nowMs);
  const langObj = {
    source_lang_user_selected: "auto",
    target_lang: tgt,
  };
  if (tgt !== "EN") {
    langObj.source_lang_computed = "EN";
  }

  const body = {
    jsonrpc: "2.0",
    method: "LMT_handle_jobs",
    id: reqId,
    params: {
      commonJobParams: {
        formality: "undefined",
        wasSpoken: false,
        regionalVariant: "en-US",
        transcribe_as: "romanize",
        mode: "translate",
        textType: "plaintext",
        advancedMode: false,
      },
      lang: langObj,
      jobs: [
        {
          sentences: [{ prefix: "", text, id: 0 }],
          kind: "default",
          raw_en_context_after: [],
          raw_en_context_before: [],
          preferred_num_beams: 1,
        },
      ],
      timestamp: ts,
    },
  };

  let json;
  try {
    json = await fetchJson(
      options.fetchImpl,
      "https://www2.deepl.com/jsonrpc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "DeepL/1627620 CFNetwork/3826.500.62.2.1 Darwin/24.4.0",
          accept: "*/*",
          "x-app-os-name": "iOS",
          "x-app-os-version": "18.4.0",
          "accept-language": "en-US,en;q=0.9",
          "x-app-device": "iPhone16,2",
          referer: "https://www.deepl.com/",
          "x-product": "translator",
          "x-app-build": "1627620",
          "x-app-version": "25.1",
        },
        body: JSON.stringify(body),
        signal: getTimeoutSignal(timeoutMs),
      },
      "DeepL"
    );
  } catch (err) {
    if (err.status === 429) {
      const rateErr = new Error("DeepL 429: Rate limited / IP blocked");
      rateErr.status = 429;
      throw rateErr;
    }
    throw err;
  }

  const beamText = json?.result?.translations?.[0]?.beams?.[0]?.sentences?.[0]?.text;
  if (typeof beamText === "string" && beamText.trim()) {
    if (DEEPL_DEPRECATED_RE.test(beamText)) {
      throw new Error("DeepL legacy JSON-RPC endpoint deprecated by DeepL");
    }
    return beamText;
  }

  const altText = json?.result?.texts?.[0]?.text;
  if (typeof altText === "string" && altText.trim()) {
    if (DEEPL_DEPRECATED_RE.test(altText)) {
      throw new Error("DeepL legacy JSON-RPC endpoint deprecated by DeepL");
    }
    return altText;
  }

  throw new Error("DeepL empty result");
}

const ENGINE_EXECUTORS = {
  google_pa: translateGooglePa,
  microsoft: translateMicrosoft,
  modernmt: translateModernMt,
  bing: translateBing,
  google: translateGoogleGtx,
  papago: translatePapago,
  translate_com: translateTranslateCom,
  yandex: translateYandex,
  mymemory: translateMyMemory,
  deepl: translateDeepL,
};

export async function executeEngine(engine, text, target = "en", options = {}) {
  const fn = ENGINE_EXECUTORS[engine];
  if (!fn) throw new Error(`Unknown engine: ${engine}`);
  return await fn(text, target, options);
}

const PLACEHOLDER_TOKEN_RE = /\[\[\s*9\s*R\s*\d+\s*\]\]/g;

function adjustSplitIndexOutOfPlaceholder(text, idx) {
  let match;
  PLACEHOLDER_TOKEN_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (idx > start && idx < end) {
      return start > 0 ? start : end;
    }
  }
  return idx;
}

/**
 * Split long text into chunks <= maxChars preserving original separators
 * and never cutting inside [[9R#]] inline protection tokens.
 */
export function splitTextIntoChunks(text, maxChars = 1500) {
  if (typeof text !== "string") return [];
  if (!text || text.length <= maxChars) return [{ text, separator: "" }];

  const chunks = [];
  let cursor = 0;

  while (cursor < text.length) {
    const remaining = text.length - cursor;
    if (remaining <= maxChars) {
      chunks.push({ text: text.slice(cursor), separator: "" });
      break;
    }

    const slice = text.slice(cursor, cursor + maxChars + 1);
    let splitPos = -1;
    let sepLen = 0;

    // 1. Prefer paragraph breaks
    const paraIdx = slice.lastIndexOf("\n\n", maxChars);
    if (paraIdx > 0) {
      splitPos = paraIdx;
      sepLen = 2;
    }

    // 2. Next prefer single line breaks
    if (splitPos <= 0) {
      const lineIdx = slice.lastIndexOf("\n", maxChars);
      if (lineIdx > 0) {
        splitPos = lineIdx;
        sepLen = 1;
      }
    }

    // 3. Next prefer sentence boundaries followed by whitespace
    if (splitPos <= 0) {
      const re = /[.!?。！？](\s+)/g;
      let m;
      while ((m = re.exec(slice)) !== null) {
        const boundary = m.index + 1;
        if (boundary <= maxChars) {
          splitPos = boundary;
          sepLen = m[1].length;
        }
      }
    }

    // 4. Next prefer any whitespace
    if (splitPos <= 0) {
      const wsRe = /\s+/g;
      let m;
      while ((m = wsRe.exec(slice)) !== null) {
        if (m.index > 0 && m.index <= maxChars) {
          splitPos = m.index;
          sepLen = m[0].length;
        }
      }
    }

    // 5. Hard slice as last resort
    if (splitPos <= 0) {
      splitPos = maxChars;
      sepLen = 0;
    }

    const safeGlobalPos = adjustSplitIndexOutOfPlaceholder(text, cursor + splitPos);
    const localSplit = Math.max(1, safeGlobalPos - cursor);
    const actualSep = safeGlobalPos === cursor + splitPos ? sepLen : 0;

    chunks.push({
      text: text.slice(cursor, cursor + localSplit),
      separator: text.slice(cursor + localSplit, cursor + localSplit + actualSep),
    });
    cursor += localSplit + actualSep;
  }

  return chunks;
}

async function translateSingleEngineWithChunking(engine, text, targetLang, options = {}) {
  const maxChars = ENGINE_MAX_CHUNK_CHARS[engine] || ENGINE_MAX_CHUNK_CHARS.default;
  const parts = splitTextIntoChunks(text, maxChars);
  if (parts.length <= 1) {
    return await executeEngine(engine, text, targetLang, options);
  }

  let output = "";
  for (const part of parts) {
    if (!part.text.trim()) {
      output += part.text + part.separator;
    } else {
      const translatedPart = await executeEngine(engine, part.text, targetLang, options);
      output += translatedPart + part.separator;
    }
  }
  return output;
}

function recordEngineSuccess(engine, latencyMs) {
  const state = getRuntimeState();
  state.engineHealth.set(engine, {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastLatencyMs: latencyMs,
    lastError: null,
    lastSuccessAt: Date.now(),
  });
}

function recordEngineFailure(engine, err) {
  const state = getRuntimeState();
  const prev = state.engineHealth.get(engine) || { consecutiveFailures: 0 };
  const isRateLimit = err?.status === 429 || /\b429\b/.test(err?.message || "");
  const cooldownMs = isRateLimit ? ENGINE_RATE_LIMIT_COOLDOWN_MS : ENGINE_COOLDOWN_MS;
  state.engineHealth.set(engine, {
    ...prev,
    consecutiveFailures: (prev.consecutiveFailures || 0) + 1,
    cooldownUntil: Date.now() + cooldownMs,
    lastError: err?.message || String(err),
  });
}

export function getEngineHealthSnapshot() {
  const state = getRuntimeState();
  return Object.fromEntries(state.engineHealth.entries());
}

/**
 * Determine ordered candidate engines according to mode, benchmarks, fallback toggle,
 * and live runtime cooldowns.
 */
export function resolveEngineCandidates({
  mode = "auto",
  engine = "google_pa",
  autoFallback = true,
  benchmarks = [],
  now = Date.now(),
} = {}) {
  const benchList = Array.isArray(benchmarks) ? benchmarks : [];
  const validIds = new Set(FREE_ENGINES_ORDER);

  const succeededBench = benchList
    .filter((b) => b && validIds.has(b.id) && b.success === true)
    .sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity))
    .map((b) => b.id);

  const failedBench = benchList
    .filter((b) => b && validIds.has(b.id) && b.success === false)
    .map((b) => b.id);

  const autoOrder = [];
  const pushUnique = (id) => {
    if (validIds.has(id) && !autoOrder.includes(id)) autoOrder.push(id);
  };

  for (const id of succeededBench) pushUnique(id);
  for (const id of FREE_ENGINES_ORDER) {
    if (!failedBench.includes(id)) pushUnique(id);
  }
  for (const id of failedBench) pushUnique(id);

  const { engineHealth } = getRuntimeState();
  const isCooledDown = (id) => (engineHealth.get(id)?.cooldownUntil || 0) > now;

  if (mode === "manual") {
    const primary = typeof engine === "string" && engine.trim() ? engine.trim() : "google_pa";
    if (!autoFallback) {
      return [primary];
    }
    const others = autoOrder.filter((id) => id !== primary);
    const healthyOthers = others.filter((id) => !isCooledDown(id));
    const cooledOthers = others.filter((id) => isCooledDown(id));
    return [primary, ...healthyOthers, ...cooledOthers];
  }

  // mode === "auto"
  const healthy = autoOrder.filter((id) => !isCooledDown(id));
  const cooled = autoOrder.filter((id) => isCooledDown(id));
  if (!autoFallback) {
    return healthy.length > 0 ? [healthy[0]] : [autoOrder[0]];
  }
  return [...healthy, ...cooled];
}

/**
 * Translate text using resolved primary engine + optional automatic fallback.
 * Optional validateTranslated(translatedText) callback rejects malformed outputs
 * (such as dropped inline placeholder tokens) so the next healthy engine tries.
 */
export async function translateWithFallback(text, options = {}) {
  if (typeof text !== "string" || !text.trim()) {
    return {
      text: typeof text === "string" ? text : "",
      engine: options.engine || "google_pa",
      fallbackFrom: null,
      latencyMs: 0,
    };
  }

  const {
    targetLang = "en",
    mode = "auto",
    engine = "google_pa",
    autoFallback = true,
    timeoutMs = 6000,
    benchmarks = [],
    fetchImpl,
    validateTranslated,
  } = options;

  const candidates = resolveEngineCandidates({
    mode,
    engine,
    autoFallback,
    benchmarks,
  });

  const primary = candidates[0] || engine || "google_pa";
  let lastError = new Error(`Primary engine '${primary}' failed`);

  for (const candidate of candidates) {
    const start = Date.now();
    try {
      const translated = await translateSingleEngineWithChunking(
        candidate,
        text,
        targetLang,
        { timeoutMs, fetchImpl }
      );
      if (typeof translated !== "string" || !translated.trim()) {
        throw new Error(`Engine '${candidate}' returned empty translation`);
      }
      if (typeof validateTranslated === "function" && !validateTranslated(translated)) {
        throw new Error(`Engine '${candidate}' corrupted protected tokens`);
      }
      const latencyMs = Math.max(1, Date.now() - start);
      recordEngineSuccess(candidate, latencyMs);
      return {
        text: translated,
        engine: candidate,
        fallbackFrom: candidate !== primary ? primary : null,
        latencyMs,
      };
    } catch (err) {
      recordEngineFailure(candidate, err);
      lastError = err;
      if (!autoFallback) break;
    }
  }

  throw new Error(
    `All translation engines failed. Last error: ${lastError?.message || String(lastError)}`
  );
}

/**
 * Benchmark all 10 free engines concurrently and sort fastest successful first.
 */
export async function benchmarkAllEngines({
  text = DEFAULT_BENCHMARK_TEXT,
  targetLang = "en",
  timeoutMs = 5000,
  fetchImpl,
} = {}) {
  const sampleInput = typeof text === "string" && text.trim() ? text.trim() : DEFAULT_BENCHMARK_TEXT;

  const results = await Promise.all(
    FREE_ENGINES.map(async (meta) => {
      const start = Date.now();
      try {
        const translated = await executeEngine(meta.id, sampleInput, targetLang, {
          timeoutMs,
          fetchImpl,
        });
        const latencyMs = Math.max(0, Date.now() - start);
        if (typeof translated === "string" && translated.trim()) {
          return {
            id: meta.id,
            name: meta.name,
            latencyMs,
            sample: translated.trim(),
            success: true,
            error: null,
          };
        }
        return {
          id: meta.id,
          name: meta.name,
          latencyMs,
          sample: "",
          success: false,
          error: "Empty translation result",
        };
      } catch (err) {
        const latencyMs = Math.max(0, Date.now() - start);
        return {
          id: meta.id,
          name: meta.name,
          latencyMs,
          sample: "",
          success: false,
          error: err?.message || String(err),
        };
      }
    })
  );

  results.sort((a, b) => {
    if (a.success && b.success) return a.latencyMs - b.latencyMs;
    if (a.success !== b.success) return a.success ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return results;
}
