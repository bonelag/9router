export const FREE_ENGINES = [
  {
    id: "google_pa",
    name: "Google Chrome PA",
    description: "Google Chrome internal translateHtml endpoint (fast, zero-key)",
  },
  {
    id: "microsoft",
    name: "Microsoft Translator",
    description: "Azure Cognitive mobile translator with HMAC signature",
  },
  {
    id: "modernmt",
    name: "ModernMT",
    description: "ModernMT web neural translation API",
  },
  {
    id: "bing",
    name: "Bing Translator",
    description: "Bing Web Translator v3 with automatic token refresh",
  },
  {
    id: "google",
    name: "Google Translate (Web GTX)",
    description: "Google Translate GTX web endpoint",
  },
  {
    id: "papago",
    name: "Naver Papago",
    description: "Naver Papago neural machine translation",
  },
  {
    id: "translate_com",
    name: "Translate.com",
    description: "Two-step language auto-detect and MT endpoint",
  },
  {
    id: "yandex",
    name: "Yandex Translator",
    description: "Yandex Browser two-step detect + translate API",
  },
  {
    id: "mymemory",
    name: "MyMemory",
    description: "MyMemory free REST translation API (short segments)",
  },
  {
    id: "deepl",
    name: "DeepL (Web / Free)",
    description: "DeepL JSON-RPC endpoint (subject to IP rate limits)",
  },
];

export const FREE_ENGINES_ORDER = FREE_ENGINES.map((engine) => engine.id);

export const FREE_ENGINE_NAMES = Object.fromEntries(
  FREE_ENGINES.map((engine) => [engine.id, engine.name])
);

export const DEFAULT_BENCHMARK_TEXT =
  "Xin chào, hãy kiểm tra lỗi trong hàm xử lý dữ liệu và tối ưu hiệu năng giúp tôi.";

export const DEFAULT_TRANSLATION_SETTINGS = {
  mode: "auto",
  engine: "google_pa",
  autoFallback: true,
  targetLang: "en",
  timeoutMs: 6000,
  benchmarks: [],
  lastBenchmarkedAt: null,
  providerEnabled: {},
};
