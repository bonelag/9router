import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FREE_ENGINES,
  FREE_ENGINES_ORDER,
  executeEngine,
  translateWithFallback,
  benchmarkAllEngines,
  resolveEngineCandidates,
  splitTextIntoChunks,
  buildMicrosoftSignature,
  buildModernMtVerify,
  computeDeeplTimestamp,
  unescapeHtml,
  resetEngineRuntimeState,
} from "../../open-sse/services/freeTranslator.js";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html" },
  });
}

describe("freeTranslator (QuickTran 10 engines port)", () => {
  beforeEach(() => {
    resetEngineRuntimeState();
  });

  it("exposes all 10 QuickTran free engines in expected default order", () => {
    expect(FREE_ENGINES).toHaveLength(10);
    expect(FREE_ENGINES_ORDER).toEqual([
      "google_pa",
      "microsoft",
      "modernmt",
      "bing",
      "google",
      "papago",
      "translate_com",
      "yandex",
      "mymemory",
      "deepl",
    ]);
  });

  it("unescapes HTML entities accurately", () => {
    expect(unescapeHtml("Tom &amp; Jerry &quot;hi&quot; &#39;ok&#x27; &lt;b&gt; &#65;")).toBe(
      "Tom & Jerry \"hi\" 'ok' <b> A"
    );
  });

  it("1. google_pa formats translateHtml protobuf JSON body and unescapes response", async () => {
    const fetchMock = vi.fn(async (url, init) => {
      expect(url).toBe("https://translate-pa.googleapis.com/v1/translateHtml");
      expect(init.method).toBe("POST");
      expect(init.headers["X-Goog-Api-Key"]).toBeTruthy();
      expect(init.headers["Content-Type"]).toBe("application/json+protobuf");
      expect(JSON.parse(init.body)).toEqual([[["Xin chào"], "auto", "en"], "wt_lib"]);
      return jsonResponse([["Hello &amp; welcome"]]);
    });

    const out = await executeEngine("google_pa", "Xin chào", "en", { fetchImpl: fetchMock });
    expect(out).toBe("Hello & welcome");
  });

  it("2. microsoft builds valid RFC3986 + HMAC-SHA256 signature and translates", async () => {
    const sig = buildMicrosoftSignature(
      "api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=zh-Hans",
      "Mon, 01 Jan 2026 00:00:00 GMT",
      "0123456789abcdef0123456789abcdef"
    );
    expect(sig).toMatch(/^MSTranslatorAndroidApp::[A-Za-z0-9+/=]+::Mon, 01 Jan 2026 00:00:00 GMT::0123456789abcdef0123456789abcdef$/);

    const fetchMock = vi.fn(async (url, init) => {
      expect(url).toBe("https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=zh-Hans");
      expect(init.headers["X-MT-Signature"]).toMatch(/^MSTranslatorAndroidApp::/);
      expect(JSON.parse(init.body)).toEqual([{ Text: "Xin chào" }]);
      return jsonResponse([{ translations: [{ text: "你好" }] }]);
    });

    const out = await executeEngine("microsoft", "Xin chào", "zh-CN", { fetchImpl: fetchMock });
    expect(out).toBe("你好");
  });

  it("3. modernmt calculates exact MD5 verify token and sends translation request", async () => {
    const ts = 1700000000000;
    const expectedMd5 = crypto
      .createHash("md5")
      .update(`webkey_E3sTuMjpP8Jez49GcYpDVH7r#${ts}#Xin chào`)
      .digest("hex");
    expect(buildModernMtVerify(ts, "Xin chào")).toBe(expectedMd5);

    const fetchMock = vi.fn(async (url, init) => {
      expect(url).toBe("https://webapi.modernmt.com/translate");
      expect(init.headers["X-HTTP-Method-Override"]).toBe("GET");
      const payload = JSON.parse(init.body);
      expect(payload.verify).toBe(expectedMd5);
      expect(payload.target).toBe("en");
      return jsonResponse({ data: { translation: "Hello &quot;world&quot;" } });
    });

    const out = await executeEngine("modernmt", "Xin chào", "en", { fetchImpl: fetchMock, ts });
    expect(out).toBe('Hello "world"');
  });

  it("4. bing scrapes IID/IG/token, caches token across calls, and refreshes on error", async () => {
    const hostHtml = `<div data-iid="translator.5023"></div><script>IG:"MYIG123";var params_AbusePreventionHelper = [1700000,"tok-first",3600000];</script>`;
    const hostHtmlFresh = `<div data-iid="translator.5024"></div><script>IG:"MYIG456";var params_AbusePreventionHelper = [1700001,"tok-second",3600000];</script>`;

    let hostCalls = 0;
    let translateCalls = 0;
    const fetchMock = vi.fn(async (url, init) => {
      if (url === "https://www.bing.com/Translator") {
        hostCalls += 1;
        return textResponse(hostCalls === 1 ? hostHtml : hostHtmlFresh);
      }
      if (url.startsWith("https://www.bing.com/ttranslatev3")) {
        translateCalls += 1;
        if (translateCalls === 3) {
          // Simulate expired token on 3rd call, triggering retry with fresh scrape
          return jsonResponse({ statusCode: 400 }, 400);
        }
        expect(init.body).toContain("fromLang=auto-detect");
        return jsonResponse([{ translations: [{ text: `Translated #${translateCalls}` }] }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const first = await executeEngine("bing", "Xin chào 1", "en", { fetchImpl: fetchMock });
    const second = await executeEngine("bing", "Xin chào 2", "en", { fetchImpl: fetchMock });
    expect(first).toBe("Translated #1");
    expect(second).toBe("Translated #2");
    expect(hostCalls).toBe(1); // Token cached between call 1 & 2

    const third = await executeEngine("bing", "Xin chào 3", "en", { fetchImpl: fetchMock });
    expect(third).toBe("Translated #4");
    expect(hostCalls).toBe(2); // Fresh host fetch after 400 failure
  });

  it("5. google GTX concatenates multi-segment arrays", async () => {
    const fetchMock = vi.fn(async (url, init) => {
      expect(url).toBe("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t");
      expect(init.body).toContain("q=");
      return jsonResponse([[["Hello ", "Xin chào "], ["world.", "thế giới."]]]);
    });

    const out = await executeEngine("google", "Xin chào thế giới.", "en", { fetchImpl: fetchMock });
    expect(out).toBe("Hello world.");
  });

  it("6. papago sends form body and extracts translatedText", async () => {
    const fetchMock = vi.fn(async (url, init) => {
      expect(url).toBe("https://papago.naver.com/api/text/translation");
      expect(init.body).toContain("source=auto");
      expect(init.body).toContain("target=en");
      return jsonResponse({ translatedText: "Hello from Papago" });
    });

    const out = await executeEngine("papago", "Xin chào", "en", { fetchImpl: fetchMock });
    expect(out).toBe("Hello from Papago");
  });

  it("7. translate_com detects language first then calls translate_mt", async () => {
    const calls = [];
    const fetchMock = vi.fn(async (url, init) => {
      calls.push({ url, body: init.body });
      if (url.endsWith("ajax_lang_auto_detect")) {
        return jsonResponse({ language: "vi" });
      }
      if (url.endsWith("translate_mt")) {
        expect(init.body).toContain("source_lang=vi");
        expect(init.body).toContain("translated_lang=en");
        return jsonResponse({ translated_text: "Fix &amp; verify" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const out = await executeEngine("translate_com", "Sửa và kiểm tra", "en", { fetchImpl: fetchMock });
    expect(out).toBe("Fix & verify");
    expect(calls).toHaveLength(2);
  });

  it("8. yandex detects language then posts translation", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes("/detect")) {
        return jsonResponse({ lang: "vi" });
      }
      if (url.includes("/translate")) {
        expect(url).toContain("lang=vi-en");
        return jsonResponse({ text: ["Hello from Yandex"] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const out = await executeEngine("yandex", "Xin chào", "en", { fetchImpl: fetchMock });
    expect(out).toBe("Hello from Yandex");
  });

  it("9. mymemory translates clean responses using Autodetect pair and rejects warning/error payloads", async () => {
    const okFetch = vi.fn(async (url) => {
      expect(url).toContain("https://api.mymemory.translated.net/get?");
      expect(url).toContain("langpair=Autodetect%7Cen");
      return jsonResponse({
        responseStatus: 200,
        responseData: { translatedText: "Hello &quot;MyMemory&quot;" },
      });
    });
    expect(await executeEngine("mymemory", "Xin chào", "en", { fetchImpl: okFetch })).toBe(
      'Hello "MyMemory"'
    );

    const warnFetch = vi.fn(async () =>
      jsonResponse({
        responseStatus: 200,
        responseData: {
          translatedText: "MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.",
        },
      })
    );
    await expect(
      executeEngine("mymemory", "Xin chào", "en", { fetchImpl: warnFetch })
    ).rejects.toThrow(/MyMemory warning/i);
  });

  it("10. deepl aligns timestamp with count of letter i and handles 429 cleanly", async () => {
    // 2 occurrences of 'i' => mod 3
    const ts = computeDeeplTimestamp("hi hi", 1000000);
    expect(ts % 3).toBe(0);

    const okFetch = vi.fn(async (url, init) => {
      expect(url).toBe("https://www2.deepl.com/jsonrpc");
      const parsed = JSON.parse(init.body);
      expect(parsed.method).toBe("LMT_handle_jobs");
      expect(parsed.params.lang.target_lang).toBe("EN");
      expect(parsed.params.lang.source_lang_computed).toBeUndefined();
      return jsonResponse({
        result: {
          translations: [{ beams: [{ sentences: [{ text: "DeepL output" }] }] }],
        },
      });
    });
    expect(await executeEngine("deepl", "Xin chào", "en", { fetchImpl: okFetch })).toBe("DeepL output");

    const rateFetch = vi.fn(async () => textResponse("rate limited", 429));
    await expect(
      executeEngine("deepl", "Xin chào", "en", { fetchImpl: rateFetch })
    ).rejects.toThrow(/429/);

    // HTTP 200 deprecation notice must trigger fallback instead of being returned as translation
    const deprecatedFallbackFetch = vi.fn(async (url) => {
      if (String(url).includes("deepl.com")) {
        return jsonResponse({
          result: {
            translations: [
              {
                beams: [
                  {
                    sentences: [
                      { text: "You're using an older version of DeepL. To continue using the app, please update to the latest version." },
                    ],
                  },
                ],
              },
            ],
          },
        });
      }
      if (String(url).includes("translate-pa.googleapis.com")) {
        return jsonResponse([["Recovered via fallback"]]);
      }
      return textResponse("down", 503);
    });
    const fallbackOut = await translateWithFallback("Xin chào", {
      mode: "manual",
      engine: "deepl",
      autoFallback: true,
      fetchImpl: deprecatedFallbackFetch,
    });
    expect(fallbackOut.engine).toBe("google_pa");
    expect(fallbackOut.fallbackFrom).toBe("deepl");
    expect(fallbackOut.text).toBe("Recovered via fallback");
  });

  it("chunks long text respecting 450 chars on MyMemory without cutting inside [[9R#]] tokens", () => {
    const longText = `${"Đoạn văn bản tiếng Việt rất dài để kiểm tra chia nhỏ nội dung ".repeat(12)} [[9R0]] ${"thêm nữa".repeat(40)}`;
    const chunks = splitTextIntoChunks(longText, 180);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(200);
    }
    const rebuilt = chunks.map((c) => c.text + c.separator).join("");
    expect(rebuilt).toBe(longText);
  });

  it("selects fastest engine in auto mode, falls back on failure/token-drop, and supports disabling fallback", async () => {
    const candidates = resolveEngineCandidates({
      mode: "auto",
      benchmarks: [
        { id: "bing", success: true, latencyMs: 420 },
        { id: "modernmt", success: true, latencyMs: 95 },
        { id: "deepl", success: false, latencyMs: 120 },
      ],
    });
    expect(candidates[0]).toBe("modernmt");
    expect(candidates[1]).toBe("bing");
    expect(candidates[candidates.length - 1]).toBe("deepl");

    // Primary drops placeholder -> validation fails -> fallback to next engine ("bing")
    const fetchWithFallback = vi.fn(async (url) => {
      if (url.includes("modernmt.com")) {
        return jsonResponse({ data: { translation: "Dropped placeholder here" } });
      }
      if (url.includes("bing.com/Translator")) {
        return textResponse(`<div data-iid="iid1"></div><script>IG:"ig1";var params_AbusePreventionHelper = [1,"t1"];</script>`);
      }
      if (url.includes("bing.com/ttranslatev3")) {
        return jsonResponse([{ translations: [{ text: "Keep [[9R0]] intact" }] }]);
      }
      throw new Error(`Unexpected: ${url}`);
    });

    const res = await translateWithFallback("Giữ [[9R0]] nguyên vẹn", {
      mode: "auto",
      autoFallback: true,
      benchmarks: [
        { id: "modernmt", success: true, latencyMs: 50 },
        { id: "bing", success: true, latencyMs: 120 },
      ],
      validateTranslated: (txt) => txt.includes("[[9R0]]"),
      fetchImpl: fetchWithFallback,
    });

    expect(res.engine).toBe("bing");
    expect(res.fallbackFrom).toBe("modernmt");
    expect(res.text).toBe("Keep [[9R0]] intact");

    // Manual mode with autoFallback=false must fail instead of falling back
    await expect(
      translateWithFallback("Thử nghiệm", {
        mode: "manual",
        engine: "google_pa",
        autoFallback: false,
        fetchImpl: vi.fn(async () => textResponse("down", 500)),
      })
    ).rejects.toThrow(/All translation engines failed/);
  });

  it("benchmarkAllEngines tests all 10 engines in parallel and sorts fastest valid first", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes("translate-pa.googleapis.com")) {
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse([["PA OK"]]);
      }
      if (url.includes("cognitive.microsofttranslator.com")) {
        return jsonResponse([{ translations: [{ text: "MS OK" }] }]);
      }
      return textResponse("error", 503);
    });

    const results = await benchmarkAllEngines({
      text: "Xin chào",
      targetLang: "en",
      fetchImpl: fetchMock,
    });

    expect(results).toHaveLength(10);
    const successes = results.filter((r) => r.success);
    expect(successes.map((r) => r.id)).toEqual(expect.arrayContaining(["google_pa", "microsoft"]));
    expect(results[0].success).toBe(true);
    expect(results[results.length - 1].success).toBe(false);
  });
});
