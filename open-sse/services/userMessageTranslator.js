import crypto from "node:crypto";
import { translateWithFallback, DEFAULT_TRANSLATION_SETTINGS } from "./freeTranslator.js";

const MAX_CONCURRENCY = 4;

const PROTECTED_XML_TAGS = [
  "system-reminder",
  "environment_context",
  "INSTRUCTIONS",
  "user_instructions",
  "AGENTS\\.md",
  "local-command-stdout",
  "local-command-stderr",
  "command-name",
  "command-message",
  "command-args",
  "ide_opened_file",
  "ide_selection",
  "file_contents",
  "task_notification",
  "context_summary",
  "CONTEXT_SUMMARY",
];

const PROTECTED_XML_RE = new RegExp(
  `<(${PROTECTED_XML_TAGS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`,
  "gi"
);

// Match fenced code blocks starting with 0-3 spaces + 3+ backticks or tildes.
// Stops at matching closing fence, or EOF if the fence is unclosed.
const FENCED_CODE_RE = /(?:^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\1[ \t]*(?=\n|$)|$)/g;

const INLINE_PROTECTED_RE =
  /`[^`\n]+`|(?:https?|file):\/\/[^\s<>()[\]{}"']+|[A-Za-z]:\\(?:[^\s"'`<>|*?()[\]{},;])+|(?:^|(?<=[\s("']))\/(?:[\w.-]+\/)+[\w.-]*/g;

const PLACEHOLDER_EXTRACT_RE = /\[\s*\[\s*9\s*R\s*(\d+)\s*\]\s*\]/gi;

const NON_ASCII_LETTER_RE = /(?![\x00-\x7F])\p{L}/u;

const QUESTION_TOOL_NAME_RE =
  /(?:^|[:./]|__)(ask_?user_?question|ask_?question|ask_?followup_?question|question|request_?user_?input|user_?question|clarify_?with_?user)$/i;

const ANSWER_XML_RE = /<(answer|user_answer)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;

const CLAUDE_QA_PAIR_RE = /"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"/g;

const JSON_EXCLUDED_KEY_RE =
  /^(question|questions|prompt|prompts|id|question_?id|tool_?use_?id|call_?id|type|status|header|title|options|label|labels|description|descriptions|code|error)$/i;

const JSON_ANSWER_KEY_RE =
  /^(answer|answers|user_?answer|response|responses|selected|notes|other|custom|custom_?text|value)$/i;

export function isCustomChatProviderId(provider) {
  return (
    typeof provider === "string" &&
    (provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-"))
  );
}

/**
 * Resolution precedence:
 *   1. Per-model override ("on" / "off")
 *   2. Custom provider-wide toggle (only for openai-compatible-* / anthropic-compatible-*)
 *   3. Off
 */
export function shouldTranslateUserMessages({
  provider,
  modelOverride,
  translationSettings,
} = {}) {
  const modelFlag = modelOverride?.translateToEnglish;
  if (modelFlag === "on" || modelFlag === true) return true;
  if (modelFlag === "off" || modelFlag === false) return false;
  if (isCustomChatProviderId(provider)) {
    return translationSettings?.providerEnabled?.[provider] === true;
  }
  return false;
}

export function isQuestionToolName(name) {
  if (typeof name !== "string" || !name.trim()) return false;
  return QUESTION_TOOL_NAME_RE.test(name.trim());
}

export function buildTranslationCacheKey(text, targetLang = "en") {
  const hash = crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
  return `${targetLang}:${hash}`;
}

export function isPureJsonPayload(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

export function maskInlineProtected(text) {
  const placeholders = [];
  const masked = text.replace(INLINE_PROTECTED_RE, (match) => {
    const token = `[[9R${placeholders.length}]]`;
    placeholders.push(match);
    return token;
  });
  return { masked, placeholders };
}

export function validateProtectedPlaceholders(translated, expectedCount) {
  if (expectedCount === 0) return true;
  if (typeof translated !== "string") return false;
  const seen = new Set();
  PLACEHOLDER_EXTRACT_RE.lastIndex = 0;
  let match;
  while ((match = PLACEHOLDER_EXTRACT_RE.exec(translated)) !== null) {
    const idx = Number(match[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < expectedCount) {
      seen.add(idx);
    }
  }
  for (let i = 0; i < expectedCount; i += 1) {
    if (!seen.has(i)) return false;
  }
  return true;
}

export function unmaskInlineProtected(translated, placeholders) {
  if (!placeholders || placeholders.length === 0) return translated;
  PLACEHOLDER_EXTRACT_RE.lastIndex = 0;
  return translated.replace(PLACEHOLDER_EXTRACT_RE, (full, idxStr) => {
    const idx = Number(idxStr);
    return Number.isInteger(idx) && idx >= 0 && idx < placeholders.length
      ? placeholders[idx]
      : full;
  });
}

export function needsTranslationToEnglish(text, targetLang = "en") {
  if (typeof text !== "string" || !text.trim()) return false;
  if (!String(targetLang).toLowerCase().startsWith("en")) return true;
  return NON_ASCII_LETTER_RE.test(text);
}

/**
 * Split text into protected regions (fenced code, IDE/CLI system XML tags)
 * and unprotected prose segments, preserving exact byte reconstruction.
 */
export function splitProtectedBlocks(text) {
  if (typeof text !== "string" || !text) return [];
  const parts = [];
  let cursor = 0;

  while (cursor < text.length) {
    FENCED_CODE_RE.lastIndex = cursor;
    PROTECTED_XML_RE.lastIndex = cursor;

    const codeMatch = FENCED_CODE_RE.exec(text);
    const xmlMatch = PROTECTED_XML_RE.exec(text);

    // Normalize leading \n consumed by FENCED_CODE_RE so the \n stays before code block.
    let nextCode = null;
    if (codeMatch) {
      const startsWithNewline = codeMatch[0].startsWith("\n");
      const start = codeMatch.index + (startsWithNewline ? 1 : 0);
      const len = codeMatch[0].length - (startsWithNewline ? 1 : 0);
      nextCode = { start, end: start + len };
    }
    const nextXml = xmlMatch
      ? { start: xmlMatch.index, end: xmlMatch.index + xmlMatch[0].length }
      : null;

    let winner = null;
    if (nextCode && nextXml) {
      winner = nextCode.start <= nextXml.start ? nextCode : nextXml;
    } else {
      winner = nextCode || nextXml;
    }

    if (!winner) {
      parts.push({ protected: false, text: text.slice(cursor) });
      break;
    }

    if (winner.start > cursor) {
      parts.push({ protected: false, text: text.slice(cursor, winner.start) });
    }
    parts.push({ protected: true, text: text.slice(winner.start, winner.end) });
    cursor = winner.end;
  }

  return parts;
}

/**
 * Register a single prose string (may span multiple protected/unprotected blocks)
 * into pending segment map and return an async-free builder function that
 * reconstructs the translated string once resolvedTranslations is populated.
 */
function registerProseString(rawText, { targetLang, queueSegment }) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;

  const blocks = splitProtectedBlocks(rawText);
  let hasTranslatableBlock = false;

  const descriptors = blocks.map((block) => {
    if (block.protected || !block.text.trim() || isPureJsonPayload(block.text)) {
      return { kind: "raw", text: block.text };
    }

    const leadingMatch = block.text.match(/^\s*/);
    const trailingMatch = block.text.match(/\s*$/);
    const leadingWs = leadingMatch ? leadingMatch[0] : "";
    const trailingWs = trailingMatch ? trailingMatch[0] : "";
    const core = block.text.slice(leadingWs.length, block.text.length - trailingWs.length);
    if (!core) return { kind: "raw", text: block.text };

    const { masked, placeholders } = maskInlineProtected(core);
    if (!needsTranslationToEnglish(masked, targetLang)) {
      return { kind: "raw", text: block.text };
    }

    hasTranslatableBlock = true;
    const cacheKey = buildTranslationCacheKey(core, targetLang);
    queueSegment({
      cacheKey,
      core,
      masked,
      placeholders,
    });

    return {
      kind: "translated",
      cacheKey,
      leadingWs,
      trailingWs,
      fallbackText: block.text,
    };
  });

  if (!hasTranslatableBlock) return null;

  return (resolvedMap) =>
    descriptors
      .map((desc) => {
        if (desc.kind === "raw") return desc.text;
        const translatedCore = resolvedMap.get(desc.cacheKey);
        if (typeof translatedCore !== "string" || !translatedCore) {
          return desc.fallbackText;
        }
        return `${desc.leadingWs}${translatedCore}${desc.trailingWs}`;
      })
      .join("");
}

function unescapeQuotedPairValue(str) {
  return str.replace(/\\(["\\ntr])/g, (_, ch) => {
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    return ch;
  });
}

function escapeQuotedPairValue(str) {
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

/**
 * Translate only user answer values inside structured Q&A tool results
 * (Claude Code / OpenCode `"Q"="A"`, `<answer>...</answer>`, JSON answers, or plain answer text).
 */
function registerQuestionAnswerString(rawText, ctx) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;

  // Format 1: Cline/Roo <answer>...</answer> or <user_answer>...</user_answer>
  ANSWER_XML_RE.lastIndex = 0;
  if (ANSWER_XML_RE.test(rawText)) {
    ANSWER_XML_RE.lastIndex = 0;
    const segments = [];
    let cursor = 0;
    let changed = false;
    let match;
    while ((match = ANSWER_XML_RE.exec(rawText)) !== null) {
      const fullStart = match.index;
      const openTagLen = match[0].indexOf(">") + 1;
      const closeTagLen = match[1].length + 3; // "</tag>"
      const innerStart = fullStart + openTagLen;
      const innerEnd = fullStart + match[0].length - closeTagLen;

      if (innerStart > cursor) {
        segments.push({ type: "raw", text: rawText.slice(cursor, innerStart) });
      }
      const inner = match[2];
      const builder = registerProseString(inner, ctx);
      if (builder) {
        changed = true;
        segments.push({ type: "builder", builder });
      } else {
        segments.push({ type: "raw", text: inner });
      }
      cursor = innerEnd;
    }
    if (!changed) return null;
    if (cursor < rawText.length) {
      segments.push({ type: "raw", text: rawText.slice(cursor) });
    }
    return (resolvedMap) =>
      segments
        .map((seg) => (seg.type === "raw" ? seg.text : seg.builder(resolvedMap)))
        .join("");
  }

  // Format 2: JSON payload inside tool result (translate answer string leaves only)
  const trimmed = rawText.trim();
  if ((trimmed[0] === "{" || trimmed[0] === "[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const leadingWs = rawText.slice(0, rawText.indexOf(trimmed[0]));
        const trailingWs = rawText.slice(leadingWs.length + trimmed.length);
        const pretty = trimmed.includes("\n") ? 2 : 0;
        const jsonBuilder = registerQuestionAnswerJsonValue(parsed, false, ctx);
        if (!jsonBuilder) return null;
        return (resolvedMap) => {
          const nextObj = jsonBuilder(resolvedMap);
          return `${leadingWs}${JSON.stringify(nextObj, null, pretty)}${trailingWs}`;
        };
      }
    } catch {
      // Not valid JSON; continue to next Q&A format check.
    }
  }

  // Format 3: Claude Code / OpenCode `"Question"="User Answer"`
  CLAUDE_QA_PAIR_RE.lastIndex = 0;
  if (CLAUDE_QA_PAIR_RE.test(rawText)) {
    CLAUDE_QA_PAIR_RE.lastIndex = 0;
    const segments = [];
    let cursor = 0;
    let changed = false;
    let match;
    while ((match = CLAUDE_QA_PAIR_RE.exec(rawText)) !== null) {
      const sepMatch = match[0].match(/^"(?:\\.|[^"\\])*"\s*=\s*"/);
      if (!sepMatch) continue;
      const answerInnerStart = match.index + sepMatch[0].length;
      const answerInnerEnd = match.index + match[0].length - 1;

      if (answerInnerStart > cursor) {
        segments.push({ type: "raw", text: rawText.slice(cursor, answerInnerStart) });
      }
      const unescapedAnswer = unescapeQuotedPairValue(match[2]);
      const builder = registerProseString(unescapedAnswer, ctx);
      if (builder) {
        changed = true;
        segments.push({
          type: "builder",
          builder: (resolvedMap) => escapeQuotedPairValue(builder(resolvedMap)),
        });
      } else {
        segments.push({ type: "raw", text: match[2] });
      }
      cursor = answerInnerEnd;
    }
    if (!changed) return null;
    if (cursor < rawText.length) {
      segments.push({ type: "raw", text: rawText.slice(cursor) });
    }
    return (resolvedMap) =>
      segments
        .map((seg) => (seg.type === "raw" ? seg.text : seg.builder(resolvedMap)))
        .join("");
  }

  // Format 4: Plain text inside confirmed question tool_result
  return registerProseString(rawText, ctx);
}

function registerQuestionAnswerJsonValue(value, inExcludedSubtree, ctx, depth = 0) {
  if (typeof value === "string") {
    if (inExcludedSubtree) return null;
    if (depth > 0 && depth <= 3) {
      return registerQuestionAnswerString(value, ctx);
    }
    return registerProseString(value, ctx);
  }
  if (Array.isArray(value)) {
    let anyChanged = false;
    const itemBuilders = value.map((item) => {
      const b = registerQuestionAnswerJsonValue(item, inExcludedSubtree, ctx, depth + 1);
      if (b) anyChanged = true;
      return { raw: item, builder: b };
    });
    if (!anyChanged) return null;
    return (resolvedMap) =>
      itemBuilders.map((entry) =>
        entry.builder ? entry.builder(resolvedMap) : entry.raw
      );
  }
  if (value && typeof value === "object") {
    let anyChanged = false;
    const entries = Object.entries(value).map(([key, val]) => {
      let nextExcluded = inExcludedSubtree;
      if (JSON_ANSWER_KEY_RE.test(key)) {
        nextExcluded = false;
      } else if (JSON_EXCLUDED_KEY_RE.test(key)) {
        nextExcluded = true;
      }
      const b = registerQuestionAnswerJsonValue(val, nextExcluded, ctx, depth + 1);
      if (b) anyChanged = true;
      return { key, raw: val, builder: b };
    });
    if (!anyChanged) return null;
    return (resolvedMap) => {
      const out = {};
      for (const entry of entries) {
        out[entry.key] = entry.builder ? entry.builder(resolvedMap) : entry.raw;
      }
      return out;
    };
  }
  return null;
}

function collectQuestionToolIds(body) {
  const ids = new Set();

  const inspectMessages = (messages) => {
    if (!Array.isArray(messages)) return;
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role !== "assistant" && msg.role !== "model") continue;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "tool_use" && block.id && isQuestionToolName(block.name)) {
            ids.add(block.id);
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const name = tc?.function?.name || tc?.name;
          if (tc?.id && isQuestionToolName(name)) {
            ids.add(tc.id);
          }
        }
      }
    }
  };

  inspectMessages(body?.messages);
  inspectMessages(body?.params?.messages);

  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call" && isQuestionToolName(item.name)) {
        if (item.call_id) ids.add(item.call_id);
        if (item.id) ids.add(item.id);
      }
    }
  }

  const inspectContents = (contents) => {
    if (!Array.isArray(contents)) return;
    for (const turn of contents) {
      if (!turn || typeof turn !== "object") continue;
      if (turn.role !== "model" && !Array.isArray(turn.parts)) continue;
      for (const part of turn.parts || []) {
        const fc = part?.functionCall;
        if (fc && fc.id && isQuestionToolName(fc.name)) {
          ids.add(fc.id);
        }
      }
    }
  };

  inspectContents(body?.contents);
  inspectContents(body?.request?.contents);

  return ids;
}

function registerMessagesArray(messages, questionToolIds, ctx) {
  if (!Array.isArray(messages)) return null;
  let anyChanged = false;

  const msgBuilders = messages.map((msg) => {
    if (!msg || typeof msg !== "object") return null;

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        const b = registerProseString(msg.content, ctx);
        if (!b) return null;
        anyChanged = true;
        return (resolvedMap) => ({ ...msg, content: b(resolvedMap) });
      }
      if (Array.isArray(msg.content)) {
        let blockChanged = false;
        const blockBuilders = msg.content.map((block) => {
          if (!block || typeof block !== "object") return null;
          if ((block.type === "text" || block.type === "input_text") && typeof block.text === "string") {
            const b = registerProseString(block.text, ctx);
            if (!b) return null;
            blockChanged = true;
            return (resolvedMap) => ({ ...block, text: b(resolvedMap) });
          }
          if (block.type === "tool_result" && questionToolIds.has(block.tool_use_id)) {
            if (typeof block.content === "string") {
              const b = registerQuestionAnswerString(block.content, ctx);
              if (!b) return null;
              blockChanged = true;
              return (resolvedMap) => ({ ...block, content: b(resolvedMap) });
            }
            if (Array.isArray(block.content)) {
              let subChanged = false;
              const subBuilders = block.content.map((sub) => {
                if (sub?.type === "text" && typeof sub.text === "string") {
                  const b = registerQuestionAnswerString(sub.text, ctx);
                  if (!b) return null;
                  subChanged = true;
                  return (resolvedMap) => ({ ...sub, text: b(resolvedMap) });
                }
                return null;
              });
              if (!subChanged) return null;
              blockChanged = true;
              return (resolvedMap) => ({
                ...block,
                content: block.content.map((sub, i) =>
                  subBuilders[i] ? subBuilders[i](resolvedMap) : sub
                ),
              });
            }
          }
          return null;
        });
        if (!blockChanged) return null;
        anyChanged = true;
        return (resolvedMap) => ({
          ...msg,
          content: msg.content.map((block, i) =>
            blockBuilders[i] ? blockBuilders[i](resolvedMap) : block
          ),
        });
      }
      return null;
    }

    if (msg.role === "tool" && questionToolIds.has(msg.tool_call_id)) {
      if (typeof msg.content === "string") {
        const b = registerQuestionAnswerString(msg.content, ctx);
        if (!b) return null;
        anyChanged = true;
        return (resolvedMap) => ({ ...msg, content: b(resolvedMap) });
      }
      if (Array.isArray(msg.content)) {
        let partChanged = false;
        const partBuilders = msg.content.map((part) => {
          if (part?.type === "text" && typeof part.text === "string") {
            const b = registerQuestionAnswerString(part.text, ctx);
            if (!b) return null;
            partChanged = true;
            return (resolvedMap) => ({ ...part, text: b(resolvedMap) });
          }
          return null;
        });
        if (!partChanged) return null;
        anyChanged = true;
        return (resolvedMap) => ({
          ...msg,
          content: msg.content.map((part, i) =>
            partBuilders[i] ? partBuilders[i](resolvedMap) : part
          ),
        });
      }
    }

    return null;
  });

  if (!anyChanged) return null;
  return (resolvedMap) =>
    messages.map((msg, i) => (msgBuilders[i] ? msgBuilders[i](resolvedMap) : msg));
}

function registerResponsesInputArray(input, questionToolIds, ctx) {
  if (!Array.isArray(input)) return null;
  let anyChanged = false;

  const itemBuilders = input.map((item) => {
    if (!item || typeof item !== "object") return null;

    if (item.role === "user") {
      if (typeof item.content === "string") {
        const b = registerProseString(item.content, ctx);
        if (!b) return null;
        anyChanged = true;
        return (resolvedMap) => ({ ...item, content: b(resolvedMap) });
      }
      if (Array.isArray(item.content)) {
        let partChanged = false;
        const partBuilders = item.content.map((part) => {
          if (
            (part?.type === "input_text" || part?.type === "text") &&
            typeof part.text === "string"
          ) {
            const b = registerProseString(part.text, ctx);
            if (!b) return null;
            partChanged = true;
            return (resolvedMap) => ({ ...part, text: b(resolvedMap) });
          }
          return null;
        });
        if (!partChanged) return null;
        anyChanged = true;
        return (resolvedMap) => ({
          ...item,
          content: item.content.map((part, i) =>
            partBuilders[i] ? partBuilders[i](resolvedMap) : part
          ),
        });
      }
      return null;
    }

    if (item.type === "function_call_output" && questionToolIds.has(item.call_id)) {
      if (typeof item.output === "string") {
        const b = registerQuestionAnswerString(item.output, ctx);
        if (!b) return null;
        anyChanged = true;
        return (resolvedMap) => ({ ...item, output: b(resolvedMap) });
      }
      if (Array.isArray(item.output)) {
        let partChanged = false;
        const partBuilders = item.output.map((part) => {
          if (
            (part?.type === "input_text" || part?.type === "text") &&
            typeof part.text === "string"
          ) {
            const b = registerQuestionAnswerString(part.text, ctx);
            if (!b) return null;
            partChanged = true;
            return (resolvedMap) => ({ ...part, text: b(resolvedMap) });
          }
          return null;
        });
        if (!partChanged) return null;
        anyChanged = true;
        return (resolvedMap) => ({
          ...item,
          output: item.output.map((part, i) =>
            partBuilders[i] ? partBuilders[i](resolvedMap) : part
          ),
        });
      }
    }

    return null;
  });

  if (!anyChanged) return null;
  return (resolvedMap) =>
    input.map((item, i) => (itemBuilders[i] ? itemBuilders[i](resolvedMap) : item));
}

function registerGeminiContentsArray(contents, questionToolIds, ctx) {
  if (!Array.isArray(contents)) return null;
  let anyChanged = false;

  const turnBuilders = contents.map((turn) => {
    if (!turn || typeof turn !== "object") return null;
    if (turn.role && turn.role !== "user") return null;
    if (!Array.isArray(turn.parts)) return null;

    let partChanged = false;
    const partBuilders = turn.parts.map((part) => {
      if (!part || typeof part !== "object") return null;
      if (typeof part.text === "string" && part.thought !== true) {
        const b = registerProseString(part.text, ctx);
        if (!b) return null;
        partChanged = true;
        return (resolvedMap) => ({ ...part, text: b(resolvedMap) });
      }
      if (
        part.functionResponse &&
        typeof part.functionResponse === "object" &&
        (isQuestionToolName(part.functionResponse.name) ||
          (part.functionResponse.id && questionToolIds.has(part.functionResponse.id)))
      ) {
        const respVal = part.functionResponse.response;
        const b =
          typeof respVal === "string"
            ? registerQuestionAnswerString(respVal, ctx)
            : registerQuestionAnswerJsonValue(respVal, false, ctx);
        if (!b) return null;
        partChanged = true;
        return (resolvedMap) => ({
          ...part,
          functionResponse: {
            ...part.functionResponse,
            response: b(resolvedMap),
          },
        });
      }
      return null;
    });

    if (!partChanged) return null;
    anyChanged = true;
    return (resolvedMap) => ({
      ...turn,
      parts: turn.parts.map((part, i) => (partBuilders[i] ? partBuilders[i](resolvedMap) : part)),
    });
  });

  if (!anyChanged) return null;
  return (resolvedMap) =>
    contents.map((turn, i) => (turnBuilders[i] ? turnBuilders[i](resolvedMap) : turn));
}

function registerKiroConversationState(conversationState, ctx) {
  if (!conversationState || typeof conversationState !== "object") return null;
  let anyChanged = false;

  const currentContent = conversationState.currentMessage?.userInputMessage?.content;
  const currentBuilder =
    typeof currentContent === "string" ? registerProseString(currentContent, ctx) : null;
  if (currentBuilder) anyChanged = true;

  let historyChanged = false;
  const historyBuilders = Array.isArray(conversationState.history)
    ? conversationState.history.map((entry) => {
        const c = entry?.userInputMessage?.content;
        if (typeof c !== "string") return null;
        const b = registerProseString(c, ctx);
        if (!b) return null;
        historyChanged = true;
        anyChanged = true;
        return (resolvedMap) => ({
          ...entry,
          userInputMessage: {
            ...entry.userInputMessage,
            content: b(resolvedMap),
          },
        });
      })
    : null;

  if (!anyChanged) return null;
  return (resolvedMap) => ({
    ...conversationState,
    ...(currentBuilder
      ? {
          currentMessage: {
            ...conversationState.currentMessage,
            userInputMessage: {
              ...conversationState.currentMessage.userInputMessage,
              content: currentBuilder(resolvedMap),
            },
          },
        }
      : {}),
    ...(historyChanged && Array.isArray(conversationState.history)
      ? {
          history: conversationState.history.map((entry, i) =>
            historyBuilders[i] ? historyBuilders[i](resolvedMap) : entry
          ),
        }
      : {}),
  });
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

/**
 * Extract all translatable user-message segments across all turns of a request,
 * batch-check 30-day cache, translate uncached segments with bounded concurrency,
 * persist new entries to cache, and rebuild the body copy-on-write.
 */
export async function translateRequestUserMessages(body, options = {}) {
  const startMs = Date.now();
  const effectiveSettings = {
    ...DEFAULT_TRANSLATION_SETTINGS,
    ...(options.settings || {}),
  };
  const targetLang = effectiveSettings.targetLang || "en";

  const emptyStats = {
    applied: false,
    targetLang,
    totalSegments: 0,
    cacheHits: 0,
    cacheMisses: 0,
    translatedCount: 0,
    failedCount: 0,
    engineUsed: null,
    durationMs: 0,
  };

  if (!body || typeof body !== "object") {
    return { body, stats: emptyStats };
  }

  const questionToolIds = collectQuestionToolIds(body);
  const pendingSegments = new Map();
  let occurrenceCount = 0;

  const queueSegment = (seg) => {
    occurrenceCount += 1;
    if (!pendingSegments.has(seg.cacheKey)) {
      pendingSegments.set(seg.cacheKey, seg);
    }
  };

  const ctx = { targetLang, queueSegment };

  const messagesBuilder = Array.isArray(body.messages)
    ? registerMessagesArray(body.messages, questionToolIds, ctx)
    : null;
  const inputBuilder = Array.isArray(body.input)
    ? registerResponsesInputArray(body.input, questionToolIds, ctx)
    : null;
  const contentsBuilder = Array.isArray(body.contents)
    ? registerGeminiContentsArray(body.contents, questionToolIds, ctx)
    : null;
  const requestContentsBuilder = Array.isArray(body.request?.contents)
    ? registerGeminiContentsArray(body.request.contents, questionToolIds, ctx)
    : null;
  const kiroBuilder = body.conversationState
    ? registerKiroConversationState(body.conversationState, ctx)
    : null;
  const commandCodeMessagesBuilder = Array.isArray(body.params?.messages)
    ? registerMessagesArray(body.params.messages, questionToolIds, ctx)
    : null;

  const anyCollected = Boolean(
    messagesBuilder ||
      inputBuilder ||
      contentsBuilder ||
      requestContentsBuilder ||
      kiroBuilder ||
      commandCodeMessagesBuilder
  );

  if (!anyCollected || pendingSegments.size === 0) {
    return { body, stats: emptyStats };
  }

  const uniqueKeys = [...pendingSegments.keys()];
  const resolvedMap = new Map();

  let cachedMap = new Map();
  if (typeof options.getCachedBatch === "function") {
    try {
      const lookup = await options.getCachedBatch(uniqueKeys);
      if (lookup instanceof Map) {
        cachedMap = lookup;
      } else if (lookup && typeof lookup === "object") {
        cachedMap = new Map(Object.entries(lookup));
      }
    } catch {
      cachedMap = new Map();
    }
  }

  let cacheHits = 0;
  const misses = [];
  for (const key of uniqueKeys) {
    const cached = cachedMap.get(key);
    const cachedText =
      typeof cached === "string"
        ? cached
        : typeof cached?.translatedText === "string"
          ? cached.translatedText
          : null;
    if (typeof cachedText === "string" && cachedText.length > 0) {
      resolvedMap.set(key, cachedText);
      cacheHits += 1;
    } else {
      misses.push(pendingSegments.get(key));
    }
  }

  const translateFn =
    typeof options.translateImpl === "function" ? options.translateImpl : translateWithFallback;
  const newCacheEntries = [];
  let translatedCount = 0;
  let failedCount = 0;
  let engineUsed = null;

  if (misses.length > 0) {
    await runWithConcurrency(misses, MAX_CONCURRENCY, async (seg) => {
      try {
        const result = await translateFn(seg.masked, {
          targetLang,
          mode: effectiveSettings.mode,
          engine: effectiveSettings.engine,
          autoFallback: effectiveSettings.autoFallback,
          timeoutMs: effectiveSettings.timeoutMs,
          benchmarks: effectiveSettings.benchmarks,
          fetchImpl: options.fetchImpl,
          validateTranslated: (candidateText) =>
            validateProtectedPlaceholders(candidateText, seg.placeholders.length),
        });

        const translatedRaw =
          typeof result === "string" ? result : result?.text || "";
        if (!translatedRaw.trim()) {
          throw new Error("Empty translation result");
        }
        if (!validateProtectedPlaceholders(translatedRaw, seg.placeholders.length)) {
          throw new Error("Protected placeholder missing after translation");
        }

        const unmasked = unmaskInlineProtected(translatedRaw, seg.placeholders);
        resolvedMap.set(seg.cacheKey, unmasked);
        translatedCount += 1;
        if (result?.engine) engineUsed = result.engine;

        newCacheEntries.push({
          cacheKey: seg.cacheKey,
          conversationId: options.conversationId || null,
          targetLang,
          engine: result?.engine || effectiveSettings.engine || "google_pa",
          sourceLength: seg.core.length,
          translatedText: unmasked,
        });
      } catch {
        // Fail open: keep original text for this segment.
        failedCount += 1;
      }
    });
  }

  if (newCacheEntries.length > 0 && typeof options.setCachedBatch === "function") {
    try {
      await options.setCachedBatch(newCacheEntries);
    } catch {
      // Cache write failure must not break the request.
    }
  }

  const applied = cacheHits > 0 || translatedCount > 0;
  let nextBody = body;
  if (applied) {
    nextBody = { ...body };
    if (messagesBuilder) nextBody.messages = messagesBuilder(resolvedMap);
    if (inputBuilder) nextBody.input = inputBuilder(resolvedMap);
    if (contentsBuilder) nextBody.contents = contentsBuilder(resolvedMap);
    if (requestContentsBuilder) {
      nextBody.request = {
        ...body.request,
        contents: requestContentsBuilder(resolvedMap),
      };
    }
    if (kiroBuilder) nextBody.conversationState = kiroBuilder(resolvedMap);
    if (commandCodeMessagesBuilder) {
      nextBody.params = {
        ...body.params,
        messages: commandCodeMessagesBuilder(resolvedMap),
      };
    }
  }

  return {
    body: nextBody,
    stats: {
      applied,
      targetLang,
      totalSegments: occurrenceCount,
      cacheHits,
      cacheMisses: misses.length,
      translatedCount,
      failedCount,
      engineUsed: engineUsed || (cacheHits > 0 ? "cache" : null),
      durationMs: Math.max(0, Date.now() - startMs),
    },
  };
}
