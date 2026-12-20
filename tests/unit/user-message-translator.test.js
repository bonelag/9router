import { describe, expect, it, vi } from "vitest";
import {
  shouldTranslateUserMessages,
  translateRequestUserMessages,
  splitProtectedBlocks,
  maskInlineProtected,
  unmaskInlineProtected,
  validateProtectedPlaceholders,
  needsTranslationToEnglish,
  buildTranslationCacheKey,
} from "../../open-sse/services/userMessageTranslator.js";

function createMemoryCache() {
  const store = new Map();
  return {
    store,
    getCachedBatch: vi.fn(async (keys) => {
      const out = new Map();
      for (const k of keys) {
        if (store.has(k)) out.set(k, store.get(k));
      }
      return out;
    }),
    setCachedBatch: vi.fn(async (entries) => {
      for (const e of entries) {
        store.set(e.cacheKey, e.translatedText);
      }
    }),
  };
}

describe("userMessageTranslator", () => {
  it("resolves translation enablement with strict precedence and custom-provider scope", () => {
    const trSettings = {
      providerEnabled: {
        "openai-compatible-custom1": true,
        openai: true, // Built-in providers must NOT obey provider-wide toggle
      },
    };

    expect(
      shouldTranslateUserMessages({
        provider: "openai-compatible-custom1",
        modelOverride: null,
        translationSettings: trSettings,
      })
    ).toBe(true);

    expect(
      shouldTranslateUserMessages({
        provider: "openai-compatible-custom1",
        modelOverride: { translateToEnglish: "off" },
        translationSettings: trSettings,
      })
    ).toBe(false);

    expect(
      shouldTranslateUserMessages({
        provider: "openai",
        modelOverride: null,
        translationSettings: trSettings,
      })
    ).toBe(false);

    expect(
      shouldTranslateUserMessages({
        provider: "openai",
        modelOverride: { translateToEnglish: "on" },
        translationSettings: trSettings,
      })
    ).toBe(true);
  });

  it("quick-skips English, pure ASCII, numbers, emojis, and non-ASCII punctuation without calling translator", () => {
    expect(needsTranslationToEnglish("Please refactor the React hook and verify 🚀 — done!")).toBe(false);
    expect(needsTranslationToEnglish("12345 -> [A]")).toBe(false);
    expect(needsTranslationToEnglish("Hãy kiểm tra lỗi")).toBe(true);
    expect(needsTranslationToEnglish("日本語テスト")).toBe(true);
  });

  it("protects fenced code blocks, IDE system tags, inline code, URLs, Windows/Unix paths, and raw JSON", async () => {
    const raw = [
      "<system-reminder>Không dịch system reminder</system-reminder>",
      "Hãy kiểm tra lỗi trong `myVar_việt` tại F:\\Code\\9router\\src\\app.js và /var/log/app.log theo tài liệu https://example.com/docs?q=1.",
      "",
      "```js",
      "// Bình luận tiếng Việt trong code block phải giữ nguyên",
      "const x = 'Xin chào';",
      "```",
      "",
      '{"tinNhan": "JSON thuần cũng không nên dịch"}',
    ].join("\n");

    const blocks = splitProtectedBlocks(raw);
    expect(blocks.some((b) => b.protected && b.text.includes("<system-reminder>"))).toBe(true);
    expect(blocks.some((b) => b.protected && b.text.includes("```js"))).toBe(true);

    const { masked, placeholders } = maskInlineProtected(
      "Xem `myVar` ở F:\\Code\\9router\\app.js hoặc https://a.b/c"
    );
    expect(placeholders).toEqual(["`myVar`", "F:\\Code\\9router\\app.js", "https://a.b/c"]);
    expect(masked).toBe("Xem [[9R0]] ở [[9R1]] hoặc [[9R2]]");
    expect(validateProtectedPlaceholders("Check [[9R 0]] at [[9R1]] or [[9R2]]", 3)).toBe(true);
    expect(validateProtectedPlaceholders("Check [[9R0]] only", 3)).toBe(false);
    expect(unmaskInlineProtected("Check [[9R 0]] at [[9R1]] or [[9R2]]", placeholders)).toBe(
      "Check `myVar` at F:\\Code\\9router\\app.js or https://a.b/c"
    );

    const translateMock = vi.fn(async (text) => ({
      text: text
        .replace("Hãy kiểm tra lỗi trong", "Please check the bug in")
        .replace("tại", "at")
        .replace("và", "and")
        .replace("theo tài liệu", "per docs"),
      engine: "google_pa",
    }));

    const body = {
      model: "gpt-4o",
      messages: [{ role: "user", content: raw }],
    };

    const res = await translateRequestUserMessages(body, {
      settings: { mode: "auto", targetLang: "en" },
      translateImpl: translateMock,
    });

    expect(translateMock).toHaveBeenCalledTimes(1); // Only the prose block, NOT XML, code block, or JSON!
    const outText = res.body.messages[0].content;
    expect(outText).toContain("<system-reminder>Không dịch system reminder</system-reminder>");
    expect(outText).toContain("// Bình luận tiếng Việt trong code block phải giữ nguyên");
    expect(outText).toContain('{"tinNhan": "JSON thuần cũng không nên dịch"}');
    expect(outText).toContain("`myVar_việt`");
    expect(outText).toContain("F:\\Code\\9router\\src\\app.js");
    expect(outText).toContain("/var/log/app.log");
    expect(outText).toContain("https://example.com/docs?q=1");
    expect(outText).toContain("Please check the bug in");
    // Original body must remain unmutated
    expect(body.messages[0].content).toBe(raw);
  });

  it("never translates assistant, system, developer, or regular tool outputs, but translates AskUserQuestion answers only", async () => {
    const translateMock = vi.fn(async (text) => ({
      text: `[EN] ${text}`,
      engine: "microsoft",
    }));

    // Anthropic-style multi-turn request with Bash tool_result + AskUserQuestion tool_result
    const anthropicBody = {
      system: "Hướng dẫn hệ thống không được dịch",
      messages: [
        { role: "user", content: "Chào bạn" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Câu trả lời của trợ lý không được dịch" },
            { type: "tool_use", id: "tool_bash_1", name: "Bash", input: { command: "ls" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool_bash_1", content: "Kết quả lệnh Bash không được dịch" },
            { type: "text", text: "Kiểm tra lại giúp tôi" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tool_qa_1", name: "AskUserQuestion", input: { questions: [] } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool_qa_1",
              content:
                'User has answered your questions: "Bạn muốn dùng database nào?"="Dùng SQLite có sẵn", "Có bật cache không?"="Yes". You can now continue.',
            },
          ],
        },
      ],
    };

    const res = await translateRequestUserMessages(anthropicBody, {
      settings: { mode: "auto", targetLang: "en" },
      translateImpl: translateMock,
    });

    expect(res.body.system).toBe("Hướng dẫn hệ thống không được dịch");
    expect(res.body.messages[0].content).toBe("[EN] Chào bạn");
    expect(res.body.messages[1].content[0].text).toBe("Câu trả lời của trợ lý không được dịch");
    // Bash tool_result untouched, sibling user text translated
    expect(res.body.messages[2].content[0].content).toBe("Kết quả lệnh Bash không được dịch");
    expect(res.body.messages[2].content[1].text).toBe("[EN] Kiểm tra lại giúp tôi");
    // AskUserQuestion: question untouched, Vietnamese answer translated, ASCII "Yes" skipped!
    expect(res.body.messages[4].content[0].content).toBe(
      'User has answered your questions: "Bạn muốn dùng database nào?"="[EN] Dùng SQLite có sẵn", "Có bật cache không?"="Yes". You can now continue.'
    );
    expect(translateMock).toHaveBeenCalledTimes(3);
  });

  it("handles JSON Q&A answers, <answer> tags, OpenAI tool/Responses function_call_output, and Gemini functionResponse", async () => {
    const translateMock = vi.fn(async (text) => ({
      text: `EN(${text})`,
      engine: "google_pa",
    }));

    // 1. OpenAI chat with tool call JSON answer & Responses API
    const openaiBody = {
      messages: [
        { role: "developer", content: "Chế độ dev không dịch" },
        {
          role: "assistant",
          tool_calls: [
            { id: "tc_q", type: "function", function: { name: "request_user_input", arguments: "{}" } },
            { id: "tc_read", type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "tc_read", content: "Nội dung file không dịch" },
        {
          role: "tool",
          tool_call_id: "tc_q",
          content: JSON.stringify({
            question: "Chọn giao diện?",
            answers: { theme: "Giao diện tối", extra: ["Tự động theo hệ thống", "English"] },
          }),
        },
      ],
    };

    const res1 = await translateRequestUserMessages(openaiBody, { translateImpl: translateMock });
    expect(res1.body.messages[0].content).toBe("Chế độ dev không dịch");
    expect(res1.body.messages[2].content).toBe("Nội dung file không dịch");
    expect(JSON.parse(res1.body.messages[3].content)).toEqual({
      question: "Chọn giao diện?",
      answers: { theme: "EN(Giao diện tối)", extra: ["EN(Tự động theo hệ thống)", "English"] },
    });

    // 2. OpenAI Responses API with Cline-style <answer> inside question function_call_output
    const responsesBody = {
      instructions: "Không dịch instructions",
      input: [
        { type: "function_call", call_id: "call_ask", name: "ask_followup_question", arguments: "{}" },
        {
          type: "function_call_output",
          call_id: "call_ask",
          output: "<question>Hỏi?</question>\n<answer>Tôi chọn phương án B nhé</answer>",
        },
        { role: "user", content: [{ type: "input_text", text: "Làm tiếp đi" }] },
      ],
    };
    const res2 = await translateRequestUserMessages(responsesBody, { translateImpl: translateMock });
    expect(res2.body.instructions).toBe("Không dịch instructions");
    expect(res2.body.input[1].output).toBe(
      "<question>Hỏi?</question>\n<answer>EN(Tôi chọn phương án B nhé)</answer>"
    );
    expect(res2.body.input[2].content[0].text).toBe("EN(Làm tiếp đi)");

    // 3. Gemini functionResponse + model turn
    const geminiBody = {
      systemInstruction: { parts: [{ text: "Hệ thống Gemini không dịch" }] },
      contents: [
        {
          role: "model",
          parts: [{ text: "Suy nghĩ", thought: true }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "ask_user_question",
                response: { question: "Tiếp tục?", answer: "Đồng ý tiếp tục" },
              },
            },
            { text: "Thực hiện bước tiếp" },
          ],
        },
      ],
    };
    const res3 = await translateRequestUserMessages(geminiBody, { translateImpl: translateMock });
    expect(res3.body.systemInstruction.parts[0].text).toBe("Hệ thống Gemini không dịch");
    expect(res3.body.contents[0].parts[0].text).toBe("Suy nghĩ");
    expect(res3.body.contents[1].parts[0].functionResponse.response).toEqual({
      question: "Tiếp tục?",
      answer: "EN(Đồng ý tiếp tục)",
    });
    expect(res3.body.contents[1].parts[1].text).toBe("EN(Thực hiện bước tiếp)");
  });

  it("backfills all untranslated turns on a long multi-turn conversation, deduplicates, and preserves byte-identical history when engine switches", async () => {
    const cache = createMemoryCache();
    let activeEngine = "google_pa";

    const translateMock = vi.fn(async (text) => ({
      text: `${activeEngine}:${text}`,
      engine: activeEngine,
    }));

    const longConversation = {
      messages: [
        { role: "user", content: "Tin nhắn 1 chưa dịch" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Tin nhắn 2 chưa dịch" },
        { role: "assistant", content: "Reply 2" },
        { role: "user", content: "Tin nhắn 3 chưa dịch" },
        { role: "assistant", content: "Reply 3" },
        { role: "user", content: "Tin nhắn 2 chưa dịch" }, // Duplicate segment to test dedup
        { role: "assistant", content: "Reply 4" },
        { role: "user", content: "Tin nhắn 5 mới gửi" },
      ],
    };

    // Turn 5: user just enabled translation mid-conversation -> must backfill all 4 unique user messages!
    const firstTurn = await translateRequestUserMessages(longConversation, {
      settings: { mode: "manual", engine: activeEngine, targetLang: "en" },
      getCachedBatch: cache.getCachedBatch,
      setCachedBatch: cache.setCachedBatch,
      translateImpl: translateMock,
    });

    expect(firstTurn.stats.applied).toBe(true);
    expect(firstTurn.stats.cacheHits).toBe(0);
    expect(firstTurn.stats.translatedCount).toBe(4);
    expect(translateMock).toHaveBeenCalledTimes(4);
    expect(firstTurn.body.messages[0].content).toBe("google_pa:Tin nhắn 1 chưa dịch");
    expect(firstTurn.body.messages[6].content).toBe("google_pa:Tin nhắn 2 chưa dịch");

    // Now switch engine to Microsoft! Subsequent turn with Turn 1..5 + new Turn 6
    // must return BYTE-IDENTICAL Turn 1..5 text from cache (for LLM prompt cache hit)!
    activeEngine = "microsoft";
    const turn6Conversation = {
      messages: [
        ...longConversation.messages,
        { role: "assistant", content: "Reply 5" },
        { role: "user", content: "Tin nhắn 6 tiếp theo" },
      ],
    };

    const nextTurn = await translateRequestUserMessages(turn6Conversation, {
      settings: { mode: "manual", engine: activeEngine, targetLang: "en" },
      getCachedBatch: cache.getCachedBatch,
      setCachedBatch: cache.setCachedBatch,
      translateImpl: translateMock,
    });

    expect(nextTurn.stats.cacheHits).toBe(4); // All 4 unique history segments hit cache
    expect(nextTurn.stats.translatedCount).toBe(1); // Only Turn 6 translated
    expect(translateMock).toHaveBeenCalledTimes(5);
    expect(nextTurn.body.messages[0].content).toBe("google_pa:Tin nhắn 1 chưa dịch");
    expect(nextTurn.body.messages[8].content).toBe("google_pa:Tin nhắn 5 mới gửi");
    expect(nextTurn.body.messages[10].content).toBe("microsoft:Tin nhắn 6 tiếp theo");

    // Cache key is engine-agnostic
    expect(buildTranslationCacheKey("Xin chào", "en")).toBe(buildTranslationCacheKey("Xin chào", "en"));
  });

  it("still backfills older non-English user turns when newest user turn is English/ASCII", async () => {
    const cache = createMemoryCache();
    const translateMock = vi.fn(async (text) => ({
      text: `EN(${text})`,
      engine: "google_pa",
    }));

    const body = {
      messages: [
        { role: "user", content: "Tin nhắn cũ bằng tiếng Việt cần backfill" },
        { role: "assistant", content: "Older assistant reply" },
        { role: "user", content: "Now continue in English please" },
      ],
    };

    const res = await translateRequestUserMessages(body, {
      getCachedBatch: cache.getCachedBatch,
      setCachedBatch: cache.setCachedBatch,
      translateImpl: translateMock,
    });

    expect(res.stats.applied).toBe(true);
    expect(res.stats.translatedCount).toBe(1);
    expect(translateMock).toHaveBeenCalledTimes(1);
    expect(res.body.messages[0].content).toBe("EN(Tin nhắn cũ bằng tiếng Việt cần backfill)");
    expect(res.body.messages[2].content).toBe("Now continue in English please");
  });

  it("fails open cleanly keeping original user text if translation fails or drops placeholders", async () => {
    const brokenTranslate = vi.fn(async () => {
      throw new Error("Network unreachable");
    });

    const body = {
      messages: [{ role: "user", content: "Giữ nguyên nếu lỗi mạng" }],
    };

    const res = await translateRequestUserMessages(body, {
      translateImpl: brokenTranslate,
    });

    expect(res.stats.applied).toBe(false);
    expect(res.stats.failedCount).toBe(1);
    expect(res.body.messages[0].content).toBe("Giữ nguyên nếu lỗi mạng");
  });
});
