"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import {
  appendAssistantVersion,
  getActiveAssistantVersionIndex,
  getAssistantVersions,
  getRegenerationContext,
  patchActiveAssistantVersion,
  selectAssistantVersion,
} from "@/shared/utils/basicChatMessages";
import {
  buildBasicChatProviderGroups,
  parseBasicChatModelsPayload,
} from "@/shared/utils/basicChatModelCatalog";
import {
  getScrollMetrics,
  resolveLayoutResizeState,
  resolveScrollEventState,
} from "@/shared/utils/basicChatScroll";
import { marked } from "marked";
import DOMPurify from "dompurify";
import hljs from "highlight.js";
import "highlight.js/styles/atom-one-dark.css";

const renderer = new marked.Renderer();
renderer.code = function({ text, lang }) {
  const language = (lang || "").match(/\S*/)[0];
  let highlighted = text;
  let finalLang = language;
  
  const escapeHtml = (str) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  
  if (language && hljs.getLanguage(language)) {
    try {
      highlighted = hljs.highlight(text, { language }).value;
    } catch (err) {
      highlighted = escapeHtml(text);
    }
  } else {
    try {
      const result = hljs.highlightAuto(text);
      highlighted = result.value;
      finalLang = result.language || language;
    } catch (err) {
      highlighted = escapeHtml(text);
    }
  }

  const rawCodeAttr = encodeURIComponent(text);

  return `
    <div class="code-block-wrapper relative my-4 rounded-xl border border-white/10 bg-[#141414] shadow-lg">
      <div class="code-block-header sticky -top-4 z-10 flex items-center justify-between px-4 py-2 bg-[#1e1e1e] border-b border-white/5 text-xs text-white/70 rounded-t-xl">
        <div class="flex items-center gap-2">
          <span class="material-symbols-outlined text-[16px]">code</span>
          <span class="font-medium capitalize">${finalLang || 'Code'}</span>
        </div>
        <button type="button" class="copy-btn hover:text-white transition flex items-center gap-1" aria-label="Copy code" data-code="${rawCodeAttr}">
          <span class="copy-icon flex items-center"><span class="material-symbols-outlined text-[16px]">content_copy</span></span>
          <span class="check-icon hidden items-center gap-1 text-green-400"><span class="material-symbols-outlined text-[16px]">check</span> <span class="text-xs">Copied!</span></span>
        </button>
      </div>
      <div class="code-block-content p-4 overflow-x-auto custom-scrollbar">
        <pre class="!m-0 !p-0 !bg-transparent !border-0"><code class="hljs language-${finalLang || ''} !bg-transparent !p-0">${highlighted}</code></pre>
      </div>
    </div>
  `;
};

marked.setOptions({ gfm: true, breaks: true, renderer });

// Render untrusted model output (message content + reasoning) to sanitized HTML.
// marked passes raw HTML through by default, so model output could inject
// <script>/<img onerror> etc. — DOMPurify strips it. SSR has no DOM (DOMPurify
// no-ops without window); messages are client-only (localStorage) so returning ""
// on the server is safe and the client re-renders sanitized after hydration.
function renderMarkdown(src) {
  const html = marked.parse(src || "");
  if (typeof window === "undefined") return "";
  return DOMPurify.sanitize(html);
}

const STORAGE_KEYS = {
  sessions: "basic-chat.sessions",
  activeSessionId: "basic-chat.activeSessionId",
  activeProviderId: "basic-chat.activeProviderId",
  draft: "basic-chat.draft",
  thinkingLevel: "basic-chat.thinkingLevel",
  mode: "basic-chat.mode",
};

// Thinking levels shown in the input toolbar. `value` is sent as `reasoning_effort`
// ("none" disables thinking); the gateway maps it to each provider's native format.
// Always displayed regardless of whether the active model supports reasoning.
const THINKING_LEVELS = [
  { value: "none", label: "No thinking", icon: "block" },
  { value: "low", label: "Low", icon: "bolt" },
  { value: "medium", label: "Medium", icon: "psychology" },
  { value: "high", label: "High", icon: "neurology" },
  { value: "xhigh", label: "Extra high", icon: "auto_awesome" },
  { value: "max", label: "Max", icon: "hotel_class" },
];

function createId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `chat_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function safeParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function textValue(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(" ");
  if (typeof value === "object") {
    if (typeof value.message === "string") return value.message;
    if (typeof value.error === "string") return value.error;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function formatRelativeTime(value) {
  if (!value) return "Now";
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return "Now";
  const diffMinutes = Math.max(1, Math.round((Date.now() - time) / 60000));
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;
  return `${Math.round(diffHours / 24)}d`;
}

function makeSessionTitle(text = "") {
  const normalized = textValue(text).replace(/\s+/g, " ").trim();
  if (!normalized) return "New chat";
  return normalized.length > 52 ? `${normalized.slice(0, 52).trimEnd()}…` : normalized;
}

function buildUserContent(message) {
  const text = textValue(message.content).trim();
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];

  if (attachments.length === 0) return text;

  const content = [];
  if (text) content.push({ type: "text", text });

  for (const attachment of attachments) {
    if (attachment?.dataUrl) {
      content.push({ type: "image_url", image_url: { url: attachment.dataUrl } });
    }
  }

  return content.length > 0 ? content : text;
}

function readAssistantText(chunk) {
  if (!chunk || typeof chunk !== "object") return "";
  const choice = chunk.choices?.[0];
  const delta = choice?.delta || {};
  const pieces = [delta.content, choice?.message?.content, chunk.output_text, chunk.text]
    .map(textValue)
    .filter(Boolean);
  return pieces[0] || "";
}

// Extract a reasoning/thinking delta from an OpenAI-format SSE chunk. Providers expose
// this under different keys (reasoning_content, reasoning, reasoning_details[].text).
function readReasoningText(chunk) {
  if (!chunk || typeof chunk !== "object") return "";
  const choice = chunk.choices?.[0];
  const delta = choice?.delta || {};
  const message = choice?.message || {};
  const details = delta.reasoning_details || message.reasoning_details;
  const detailText = Array.isArray(details)
    ? details.map((d) => textValue(d?.text || d?.content)).filter(Boolean).join("")
    : "";
  const pieces = [
    delta.reasoning_content,
    typeof delta.reasoning === "string" ? delta.reasoning : delta.reasoning?.content,
    message.reasoning_content,
    detailText,
  ].map(textValue).filter(Boolean);
  return pieces[0] || "";
}

// Claude Messages SSE that may leak through without OpenAI translation (or when a
// third-party anthropic-compatible gateway streams native Anthropic events).
function readClaudeNativeParts(chunk) {
  if (!chunk || typeof chunk !== "object" || typeof chunk.type !== "string") {
    return { content: "", reasoning: "" };
  }

  if (chunk.type === "content_block_delta") {
    const delta = chunk.delta || {};
    if (delta.type === "thinking_delta" && delta.thinking) {
      return { content: "", reasoning: textValue(delta.thinking) };
    }
    if (delta.type === "text_delta" && delta.text) {
      return { content: textValue(delta.text), reasoning: "" };
    }
    return { content: "", reasoning: "" };
  }

  if (chunk.type === "content_block_start") {
    const block = chunk.content_block;
    if (block?.type === "thinking" && block.thinking) {
      return { content: "", reasoning: textValue(block.thinking) };
    }
    if (block?.type === "text" && block.text) {
      return { content: textValue(block.text), reasoning: "" };
    }
    return { content: "", reasoning: "" };
  }

  // Non-streaming Claude message body
  if ((chunk.type === "message" || Array.isArray(chunk.content)) && Array.isArray(chunk.content)) {
    let content = "";
    let reasoning = "";
    for (const block of chunk.content) {
      if (block?.type === "thinking" && block.thinking) reasoning += textValue(block.thinking);
      else if (block?.type === "text" && block.text) content += textValue(block.text);
    }
    return { content, reasoning };
  }

  return { content: "", reasoning: "" };
}

// Streaming-safe splitter for <think>...</think> embedded in content.
// claude-to-openai emits those tags as content wrappers; some gateways put the
// entire thinking body inside the tags with no reasoning_content field.
function createThinkTagSplitter() {
  let inThink = false;
  let carry = "";

  return function feed(chunk) {
    if (!chunk) return { content: "", reasoning: "" };
    let s = carry + chunk;
    carry = "";
    let content = "";
    let reasoning = "";

    while (s.length > 0) {
      if (!inThink) {
        const open = s.indexOf("<think>");
        if (open === -1) {
          // Hold a possible partial open-tag suffix so we don't leak "<thi" into content.
          let hold = 0;
          for (let k = Math.min(6, s.length); k >= 1; k -= 1) {
            if ("<think>".startsWith(s.slice(-k))) {
              hold = k;
              break;
            }
          }
          content += s.slice(0, s.length - hold);
          carry = s.slice(s.length - hold);
          break;
        }
        content += s.slice(0, open);
        s = s.slice(open + "<think>".length);
        inThink = true;
      } else {
        const close = s.indexOf("</think>");
        if (close === -1) {
          let hold = 0;
          for (let k = Math.min(8, s.length); k >= 1; k -= 1) {
            if ("</think>".startsWith(s.slice(-k))) {
              hold = k;
              break;
            }
          }
          reasoning += s.slice(0, s.length - hold);
          carry = s.slice(s.length - hold);
          break;
        }
        reasoning += s.slice(0, close);
        s = s.slice(close + "</think>".length);
        inThink = false;
      }
    }

    return { content, reasoning };
  };
}

// Unified stream-chunk reader: OpenAI fields + Claude native + <think> tags.
function extractStreamParts(chunk, thinkSplitter) {
  let reasoning = readReasoningText(chunk);
  let text = readAssistantText(chunk);

  if (!reasoning && !text) {
    const claude = readClaudeNativeParts(chunk);
    reasoning = claude.reasoning;
    text = claude.content;
  }

  let content = "";
  if (text) {
    const split = thinkSplitter(text);
    content = split.content;
    if (split.reasoning) reasoning = `${reasoning || ""}${split.reasoning}`;
  }

  return { content, reasoning: reasoning || "" };
}

async function fileToDataUrl(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

// Force-download an image. The <a download> attribute is ignored for cross-origin
// URLs (remote provider images), so fetch → blob → object URL to make it work for
// both data: URLs and remote http(s) results. Falls back to opening in a new tab.
async function downloadImage(src, filename) {
  try {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename || "image.png";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  } catch {
    globalThis.open?.(src, "_blank", "noopener");
  }
}

function cloneSession(session) {
  return {
    ...session,
    messages: Array.isArray(session.messages) ? session.messages.map((message) => ({ ...message })) : [],
  };
}

export default function BasicChatPageClient() {
  const [providerGroups, setProviderGroups] = useState([]);
  const [loadingData, setLoadingData] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [sessions, setSessions] = useState(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = safeParse(globalThis.localStorage.getItem(STORAGE_KEYS.sessions), []);
      return Array.isArray(saved) ? saved.map((session) => ({
        ...session,
        messages: Array.isArray(session.messages) ? session.messages : [],
      })) : [];
    } catch { return []; }
  });
  const [activeSessionId, setActiveSessionId] = useState(() => {
    if (typeof window === "undefined") return "";
    return globalThis.localStorage.getItem(STORAGE_KEYS.activeSessionId) || "";
  });
  const [activeProviderId, setActiveProviderId] = useState(() => {
    if (typeof window === "undefined") return "";
    return globalThis.localStorage.getItem(STORAGE_KEYS.activeProviderId) || "";
  });
  const [activeModelId, setActiveModelId] = useState("");
  const [draft, setDraft] = useState(() => {
    if (typeof window === "undefined") return "";
    return globalThis.localStorage.getItem(STORAGE_KEYS.draft) || "";
  });
  const [attachments, setAttachments] = useState([]);
  const [previewImage, setPreviewImage] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [expandedReasoning, setExpandedReasoning] = useState({});
  const [isHydrated, setIsHydrated] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [modelProviderFilter, setModelProviderFilter] = useState("all");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [thinkingLevel, setThinkingLevel] = useState(() => {
    if (typeof window === "undefined") return "medium";
    return globalThis.localStorage.getItem(STORAGE_KEYS.thinkingLevel) || "medium";
  });
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [mode, setMode] = useState(() => {
    if (typeof window === "undefined") return "chat";
    return globalThis.localStorage.getItem(STORAGE_KEYS.mode) || "chat";
  });
  const { copied, copy } = useCopyToClipboard();
  // True when the user picks the mode manually — suppresses auto-switch on model change.
  const modeManualRef = useRef(false);
  const fileInputRef = useRef(null);
  const textareaRef = useRef(null);
  const abortRef = useRef(null);
  const initializedRef = useRef(false);
  const modelMenuTriggerRef = useRef(null);
  const modelMenuRef = useRef(null);
  const historyButtonRef = useRef(null);
  const historyMenuRef = useRef(null);
  const thinkingMenuRef = useRef(null);
  const messagesScrollRef = useRef(null);
  const messagesContentRef = useRef(null);
  const shouldAutoScrollRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const scrollRafRef = useRef(0);
  const programmaticTimerRef = useRef(null);
  const scrollEndCleanupRef = useRef(null);

  const cancelProgrammaticScroll = useCallback(() => {
    programmaticScrollRef.current = false;
    if (programmaticTimerRef.current) {
      clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = null;
    }
    if (scrollEndCleanupRef.current) {
      scrollEndCleanupRef.current();
      scrollEndCleanupRef.current = null;
    }
  }, []);

  const scheduleScrollToBottom = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const el = messagesScrollRef.current;
      if (!el || !shouldAutoScrollRef.current || programmaticScrollRef.current) return;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom((prev) => (prev ? false : prev));
    });
  }, []);

  const handleMessagesScroll = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    const next = resolveScrollEventState({
      metrics: el,
      prevScrollTop: lastScrollTopRef.current,
      prevScrollHeight: lastScrollHeightRef.current,
      wasAutoScroll: shouldAutoScrollRef.current,
      isProgrammaticScroll: programmaticScrollRef.current,
    });
    shouldAutoScrollRef.current = next.shouldAutoScroll;
    if (programmaticScrollRef.current && !next.isProgrammaticScroll) {
      cancelProgrammaticScroll();
    }
    lastScrollTopRef.current = next.lastScrollTop;
    lastScrollHeightRef.current = next.lastScrollHeight;
    setShowScrollToBottom((prev) => (prev === next.showJumpButton ? prev : next.showJumpButton));
  }, [cancelProgrammaticScroll]);

  const handleMessagesWheel = useCallback((event) => {
    if (event.deltaY >= 0) return;
    const el = messagesScrollRef.current;
    if (!el || !getScrollMetrics(el).hasOverflow) return;
    shouldAutoScrollRef.current = false;
    cancelProgrammaticScroll();
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = 0;
    }
  }, [cancelProgrammaticScroll]);

  const handleMessagesTouchStart = useCallback(() => {
    if (programmaticScrollRef.current) {
      cancelProgrammaticScroll();
    }
  }, [cancelProgrammaticScroll]);

  const handleJumpToBottom = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;

    cancelProgrammaticScroll();
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = 0;
    }

    shouldAutoScrollRef.current = true;
    setShowScrollToBottom(false);

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

    if (prefersReducedMotion || typeof el.scrollTo !== "function") {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      return;
    }

    programmaticScrollRef.current = true;
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;

    const finishProgrammatic = () => {
      if (!programmaticScrollRef.current) return;
      cancelProgrammaticScroll();
      const node = messagesScrollRef.current;
      if (!node || !shouldAutoScrollRef.current) return;
      // Snap to the latest bottom in case new tokens streamed in during smooth scroll.
      if (getScrollMetrics(node).distanceFromBottom > 1) {
        node.scrollTop = node.scrollHeight;
        lastScrollTopRef.current = node.scrollTop;
        lastScrollHeightRef.current = node.scrollHeight;
      }
    };

    const onScrollEnd = () => finishProgrammatic();
    scrollEndCleanupRef.current = () => {
      el.removeEventListener("scrollend", onScrollEnd);
    };
    el.addEventListener("scrollend", onScrollEnd, { once: true });
    programmaticTimerRef.current = setTimeout(finishProgrammatic, 500);

    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [cancelProgrammaticScroll]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
      cancelProgrammaticScroll();
    };
  }, [cancelProgrammaticScroll]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsHydrated(true);

    const handleCopyClick = async (e) => {
      const btn = e.target.closest('.copy-btn');
      if (!btn) return;
      
      const rawCode = btn.getAttribute('data-code');
      if (rawCode == null) return;
      
      try {
        await navigator.clipboard.writeText(decodeURIComponent(rawCode));
        const copyIcon = btn.querySelector('.copy-icon');
        const checkIcon = btn.querySelector('.check-icon');
        if (copyIcon) copyIcon.style.display = 'none';
        if (checkIcon) checkIcon.style.display = 'flex';
        setTimeout(() => {
          if (copyIcon) copyIcon.style.display = 'flex';
          if (checkIcon) checkIcon.style.display = 'none';
        }, 2000);
      } catch (err) {
        console.error('Failed to copy', err);
      }
    };
    
    document.addEventListener('click', handleCopyClick);
    return () => document.removeEventListener('click', handleCopyClick);
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      setLoadingData(true);
      setLoadError("");

      try {
        const [providersRes, modelsRes] = await Promise.all([
          fetch("/api/providers", { cache: "no-store" }),
          fetch("/v1/models", {
            cache: "no-store",
            headers: { "x-9r-dashboard-client": "1" },
          }),
        ]);
        const providersData = await providersRes.json().catch(() => ({}));
        const modelsData = await modelsRes.json().catch(() => ({}));

        if (!providersRes.ok) {
          throw new Error(textValue(providersData?.error?.message || providersData?.error) || "Failed to load providers.");
        }
        if (!modelsRes.ok) {
          throw new Error(textValue(modelsData?.error?.message || modelsData?.error) || "Failed to load 9Router models.");
        }

        const allConnections = Array.isArray(providersData.connections)
          ? providersData.connections
          : [];
        const activeConnections = allConnections.filter((connection) => connection?.isActive !== false);

        // /v1/models is the authoritative catalog. It already applies 9Router's
        // provider availability, enabled/disabled, deleted, alias, custom-model,
        // and live-catalog rules (including no-auth providers like OpenCode Free),
        // so Basic Chat must not query providers individually.
        const normalized = buildBasicChatProviderGroups(
          allConnections,
          parseBasicChatModelsPayload(modelsData),
        );

        if (!cancelled) {
          setProviderGroups(normalized);
          if (normalized.length === 0) {
            setLoadError(
              activeConnections.length === 0
                ? "No providers connected yet."
                : "Providers connected but no models available.",
            );
          }
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(textValue(error?.message) || "Failed to load providers/models.");
          setProviderGroups([]);
        }
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    }

    loadData();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handleClickOutside = (event) => {
      const clickedModelTrigger = modelMenuTriggerRef.current?.contains(event.target);
      const clickedModelMenu = modelMenuRef.current?.contains(event.target);
      if (!clickedModelTrigger && !clickedModelMenu) {
        setModelMenuOpen(false);
        setModelSearch("");
        setModelProviderFilter("all");
      }
      const clickedHistoryTrigger = historyButtonRef.current?.contains(event.target);
      const clickedHistoryMenu = historyMenuRef.current?.contains(event.target);
      if (!clickedHistoryTrigger && !clickedHistoryMenu) {
        setHistoryOpen(false);
      }
      if (thinkingMenuRef.current && !thinkingMenuRef.current.contains(event.target)) {
        setThinkingMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Esc closes the image lightbox.
  useEffect(() => {
    if (!previewImage) return;
    const onKey = (event) => {
      if (event.key === "Escape") setPreviewImage("");
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [previewImage]);

  // Auto-grow the input: height follows content, capped at ~3.5 lines (leading-6 = 24px
  // → 84px) after which it scrolls. Runs on every draft change (incl. clear-on-send).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const maxHeight = 84;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [draft]);

  const modelIndex = useMemo(() => {
    const map = new Map();
    for (const group of providerGroups) {
      for (const model of group.models) {
        map.set(model.id, {
          ...model,
          providerId: group.providerId,
          providerName: group.providerName,
        });
      }
    }
    return map;
  }, [providerGroups]);

  const activeProviderGroup = useMemo(() => {
    return providerGroups.find((group) => group.providerId === activeProviderId) || providerGroups[0] || null;
  }, [providerGroups, activeProviderId]);

  const activeModel = useMemo(() => {
    if (activeModelId && modelIndex.has(activeModelId)) return modelIndex.get(activeModelId);
    if (activeSessionId) {
      const session = sessions.find((item) => item.id === activeSessionId);
      if (session?.modelId && modelIndex.has(session.modelId)) return modelIndex.get(session.modelId);
    }
    return activeProviderGroup?.models?.[0] || null;
  }, [activeModelId, modelIndex, activeProviderGroup, sessions, activeSessionId]);

  const currentSession = useMemo(() => sessions.find((session) => session.id === activeSessionId) || null, [sessions, activeSessionId]);
  const currentMessages = currentSession?.messages || [];
  const lastMessage = currentMessages.length > 0 ? currentMessages[currentMessages.length - 1] : null;
  const lastMessageStatus = lastMessage?.status || "";
  const lastMessageImageCount = lastMessage?.images?.length || 0;

  // Reset sticky follow mode and jump to the latest message on hydration or session switch.
  useEffect(() => {
    if (!isHydrated) return;
    cancelProgrammaticScroll();
    shouldAutoScrollRef.current = true;
    lastScrollTopRef.current = 0;
    lastScrollHeightRef.current = 0;
    scheduleScrollToBottom();
  }, [activeSessionId, isHydrated, cancelProgrammaticScroll, scheduleScrollToBottom]);

  // Follow new messages and streaming output while sticky auto-scroll is active.
  useEffect(() => {
    if (!isHydrated) return;
    if (shouldAutoScrollRef.current) {
      scheduleScrollToBottom();
    }
  }, [
    isHydrated,
    currentMessages.length,
    streamingMessageId,
    streamingText,
    streamingReasoning,
    lastMessageStatus,
    lastMessageImageCount,
    scheduleScrollToBottom,
  ]);

  // Track content & viewport size changes (markdown/code growth, async image loads, composer resize).
  useEffect(() => {
    const scrollEl = messagesScrollRef.current;
    const contentEl = messagesContentRef.current;
    if (!scrollEl || !contentEl || typeof ResizeObserver === "undefined") return;

    const handleResize = () => {
      const node = messagesScrollRef.current;
      if (!node) return;
      const next = resolveLayoutResizeState({
        metrics: node,
        shouldAutoScroll: shouldAutoScrollRef.current,
        isProgrammaticScroll: programmaticScrollRef.current,
      });
      shouldAutoScrollRef.current = next.shouldAutoScroll;
      setShowScrollToBottom((prev) => (prev === next.showJumpButton ? prev : next.showJumpButton));
      if (next.needsFollowScroll) {
        scheduleScrollToBottom();
      } else if (!programmaticScrollRef.current) {
        lastScrollTopRef.current = node.scrollTop;
        lastScrollHeightRef.current = node.scrollHeight;
      }
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(contentEl);
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [scheduleScrollToBottom]);

  // Auto-switch mode to match the selected model's kind, unless the user picked a mode
  // manually this session. Image-gen models → "image"; everything else → "chat".
  useEffect(() => {
    if (!activeModel || modeManualRef.current) return;
    const next = activeModel.isImageGen ? "image" : "chat";
    setMode((prev) => (prev === next ? prev : next));
  }, [activeModel]);

  const filteredProviderGroups = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    if (!query) return providerGroups;
    return providerGroups
      .map((group) => {
        const providerMatches = group.providerName.toLowerCase().includes(query);
        const models = providerMatches
          ? group.models
          : group.models.filter((model) =>
              model.name.toLowerCase().includes(query) ||
              String(model.displayModel || model.requestModel || model.id).toLowerCase().includes(query));
        return { ...group, models };
      })
      .filter((group) => group.models.length > 0);
  }, [providerGroups, modelSearch]);

  const visibleProviderGroups = useMemo(() => {
    if (modelProviderFilter === "all") return filteredProviderGroups;
    return filteredProviderGroups.filter((group) => group.providerId === modelProviderFilter);
  }, [filteredProviderGroups, modelProviderFilter]);

  const totalMatchingModels = useMemo(
    () => filteredProviderGroups.reduce((sum, group) => sum + group.models.length, 0),
    [filteredProviderGroups]
  );

  const visibleModelCount = useMemo(
    () => visibleProviderGroups.reduce((sum, group) => sum + group.models.length, 0),
    [visibleProviderGroups]
  );

  const sessionItems = useMemo(() => [...sessions].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()), [sessions]);
  const canSend = !isSending && !!activeModel && (mode === "image"
    ? draft.trim().length > 0
    : (draft.trim().length > 0 || attachments.length > 0));

  useEffect(() => {
    if (!isHydrated) return;
    try {
      globalThis.localStorage.setItem(STORAGE_KEYS.sessions, JSON.stringify(sessions));
      globalThis.localStorage.setItem(STORAGE_KEYS.activeSessionId, activeSessionId);
      globalThis.localStorage.setItem(STORAGE_KEYS.activeProviderId, activeProviderId);
      globalThis.localStorage.setItem(STORAGE_KEYS.draft, draft);
      globalThis.localStorage.setItem(STORAGE_KEYS.thinkingLevel, thinkingLevel);
      globalThis.localStorage.setItem(STORAGE_KEYS.mode, mode);
    } catch {
      // Ignore storage errors.
    }
  }, [isHydrated, sessions, activeSessionId, activeProviderId, draft, thinkingLevel, mode]);

  useEffect(() => {
    if (!isHydrated || loadingData || initializedRef.current) return;
    if (providerGroups.length === 0) return;

    const savedProvider = providerGroups.find((group) => group.providerId === activeProviderId) || providerGroups[0];
    const savedModel = activeModelId && modelIndex.has(activeModelId)
      ? modelIndex.get(activeModelId)
      : savedProvider.models[0];

    if (sessions.length > 0) {
      const session = sessions.find((item) => item.id === activeSessionId) || sessions[0];
      const sessionModel = session?.modelId && modelIndex.has(session.modelId)
        ? modelIndex.get(session.modelId)
        : savedModel;
      initializedRef.current = true;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setActiveSessionId(session.id);
      setActiveProviderId(sessionModel?.providerId || savedProvider.providerId);
      setActiveModelId(sessionModel?.id || savedModel.id);
      return;
    }

    const session = {
      id: createId(),
      title: "New chat",
      providerId: savedProvider.providerId,
      providerName: savedProvider.providerName,
      modelId: savedModel.id,
      modelName: savedModel.name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
    };

    initializedRef.current = true;
    setSessions([session]);
    setActiveSessionId(session.id);
    setActiveProviderId(savedProvider.providerId);
    setActiveModelId(savedModel.id);
  }, [isHydrated, loadingData, providerGroups, modelIndex, sessions, activeSessionId, activeProviderId, activeModelId]);

  const updateSession = (sessionId, updater) => {
    setSessions((prev) => prev.map((session) => (session.id === sessionId ? updater(cloneSession(session)) : session)));
  };

  const ensureSessionForModel = (model) => {
    if (!model) return null;
    return {
      id: createId(),
      title: "New chat",
      providerId: model.providerId,
      providerName: model.providerName,
      modelId: model.id,
      modelName: model.name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
    };
  };

  const handleNewChat = () => {
    if (!activeModel) return;
    const session = ensureSessionForModel(activeModel);
    if (!session) return;
    setSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
    setActiveProviderId(session.providerId);
    setActiveModelId(session.modelId);
    setDraft("");
    setAttachments([]);
    setStreamingMessageId("");
    setStreamingText("");
  };

  const handleSelectSession = (sessionId) => {
    const session = sessions.find((item) => item.id === sessionId);
    if (!session) return;
    setActiveSessionId(sessionId);
    setActiveProviderId(session.providerId || activeProviderId);
    setActiveModelId(session.modelId || activeModelId);
    setHistoryOpen(false);
  };

  // Delete a specific session from the history list. Keeps the active chat stable
  // unless the deleted one *was* active, in which case fall back to the newest.
  const handleDeleteSession = (sessionId) => {
    const nextSessions = sessions.filter((session) => session.id !== sessionId);
    setSessions(nextSessions);
    if (sessionId !== activeSessionId) return;
    const fallback = nextSessions[0] || null;
    if (fallback) {
      setActiveSessionId(fallback.id);
      setActiveProviderId(fallback.providerId);
      setActiveModelId(fallback.modelId);
    } else {
      setActiveSessionId("");
      setActiveProviderId("");
      setActiveModelId("");
    }
  };

  const handleSelectProvider = (providerId) => {
    const group = providerGroups.find((item) => item.providerId === providerId);
    if (!group || group.models.length === 0) return;
    const nextModel = group.models[0];

    const current = sessions.find((session) => session.id === activeSessionId);
    if (current && current.messages.length > 0) {
      const session = ensureSessionForModel(nextModel);
      if (!session) return;
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
    } else if (current) {
      setSessions((prev) => prev.map((item) => (item.id === current.id ? {
        ...item,
        providerId: group.providerId,
        providerName: group.providerName,
        modelId: nextModel.id,
        modelName: nextModel.name,
      } : item)));
      setActiveSessionId(current.id);
    }

    setActiveProviderId(group.providerId);
    setActiveModelId(nextModel.id);
    setModelMenuOpen(false);
    setModelSearch("");
    setModelProviderFilter("all");
  };

  const handleSelectModel = (modelId) => {
    const model = modelIndex.get(modelId);
    if (!model) return;

    const current = sessions.find((session) => session.id === activeSessionId);
    if (current && current.messages.length > 0) {
      const session = ensureSessionForModel(model);
      if (!session) return;
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
    } else if (current) {
      setSessions((prev) => prev.map((item) => (item.id === current.id ? {
        ...item,
        providerId: model.providerId,
        providerName: model.providerName,
        modelId: model.id,
        modelName: model.name,
      } : item)));
      setActiveSessionId(current.id);
    } else {
      const session = ensureSessionForModel(model);
      if (!session) return;
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
    }

    setActiveProviderId(model.providerId);
    setActiveModelId(model.id);
    setModelMenuOpen(false);
    setModelSearch("");
    setModelProviderFilter("all");
  };

  const handleAttachFiles = async (event) => {
    await addImageFiles(event.target.files);
    event.target.value = "";
  };

  // Convert image files (from file picker or clipboard paste) into attachments.
  // Non-image files are ignored. Returns the number of images added.
  const addImageFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    const images = files.filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return 0;

    const converted = await Promise.all(images.map(async (file) => ({
      id: createId(),
      name: file.name || `pasted-${Date.now()}.${(file.type.split("/")[1] || "png")}`,
      type: file.type,
      size: file.size,
      dataUrl: await fileToDataUrl(file),
    })));

    setAttachments((prev) => [...prev, ...converted]);
    return converted.length;
  };

  // Ctrl/Cmd+V: pull image files off the clipboard and attach them (chat + image modes).
  const handlePaste = async (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;

    const files = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;

    // Keep the pasted image out of the text box; only attach it.
    event.preventDefault();
    await addImageFiles(files);
  };

  const removeAttachment = (attachmentId) => {
    setAttachments((prev) => prev.filter((attachment) => attachment.id !== attachmentId));
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const finalizeSessionTitle = (sessionId, titleSeed) => {
    const title = makeSessionTitle(titleSeed);
    updateSession(sessionId, (session) => ({
      ...session,
      title: session.title === "New chat" ? title : session.title,
      updatedAt: new Date().toISOString(),
    }));
  };

  const sendMessage = async ({ retryMessageId = "" } = {}) => {
    const model = activeModel || activeProviderGroup?.models?.[0] || null;
    if (!model) return;

    let sessionId = activeSessionId;
    let session = sessions.find((item) => item.id === sessionId);
    if (retryMessageId && !session) return;
    if (!session) {
      session = ensureSessionForModel(model);
      if (!session) return;
      sessionId = session.id;
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(sessionId);
    }

    const retryContext = retryMessageId
      ? getRegenerationContext(session.messages, retryMessageId)
      : null;
    if (retryMessageId && !retryContext) return;

    const userText = retryContext
      ? textValue(retryContext.userMessage.content).trim()
      : draft.trim();
    const userAttachments = retryContext
      ? (retryContext.userMessage.attachments || [])
      : attachments;
    if (!userText && userAttachments.length === 0) return;

    const userMessage = retryContext ? null : {
      id: createId(),
      role: "user",
      content: userText,
      attachments: userAttachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        type: attachment.type,
        dataUrl: attachment.dataUrl,
      })),
      createdAt: new Date().toISOString(),
    };

    const requestMode = retryContext?.assistantMessage?.mode
      || (retryContext?.assistantMessage?.images?.length ? "image" : mode);

    const assistantMessageId = retryContext?.assistantMessage?.id || createId();
    const nextAssistantVersion = {
      content: "",
      createdAt: new Date().toISOString(),
      status: "streaming",
      mode: requestMode,
    };
    const assistantMessage = retryContext
      ? appendAssistantVersion(retryContext.assistantMessage, nextAssistantVersion)
      : {
          id: assistantMessageId,
          role: "assistant",
          ...nextAssistantVersion,
        };

    const nextMessages = retryContext
      ? [...retryContext.history, assistantMessage]
      : [...(session.messages || []), userMessage, assistantMessage];
    setSessions((prev) => prev.map((item) => (item.id === sessionId ? {
      ...item,
      providerId: model.providerId,
      providerName: model.providerName,
      modelId: model.id,
      modelName: model.name,
      messages: nextMessages,
      updatedAt: new Date().toISOString(),
      title: item.title === "New chat" ? makeSessionTitle(userText) : item.title,
    } : item)));
    if (!retryContext) {
      setDraft("");
      setAttachments([]);
    }
    setLoadError("");
    setIsSending(true);
    setStreamingMessageId(assistantMessageId);
    setStreamingText("");
    setStreamingReasoning("");
    shouldAutoScrollRef.current = true;
    cancelProgrammaticScroll();
    setShowScrollToBottom(false);
    scheduleScrollToBottom();
    abortRef.current?.abort();
    abortRef.current = new AbortController();

    const requestMessages = nextMessages
      .filter((message) => !(message.role === "assistant" && message.id === assistantMessageId))
      .map((message) => ({
        role: message.role,
        content: message.role === "user" ? buildUserContent(message) : message.content,
      }));

    // Image-generation mode: single JSON call to /v1/images/generations, render the image.
    if (requestMode === "image") {
      try {
        const imageBody = {
          model: model.requestModel || model.id,
          prompt: userText,
          n: 1,
        };

        const response = await fetch("/api/v1/images/generations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-9r-dashboard-client": "1",
          },
          body: JSON.stringify(imageBody),
          signal: abortRef.current.signal,
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(textValue(data.error || data.message || `Request failed (${response.status})`));
        }

        const images = (Array.isArray(data?.data) ? data.data : [])
          .map((item) => (item?.b64_json ? `data:image/png;base64,${item.b64_json}` : item?.url))
          .filter(Boolean);

        if (images.length === 0) throw new Error("No image returned");

        updateSession(sessionId, (currentSession) => ({
          ...currentSession,
          messages: currentSession.messages.map((message) => (
            message.id === assistantMessageId
              ? patchActiveAssistantVersion(message, { images, status: "done" })
              : message
          )),
          updatedAt: new Date().toISOString(),
        }));
        finalizeSessionTitle(sessionId, userText);
      } catch (error) {
        if (error.name !== "AbortError") {
          const errorText = textValue(error?.message || error);
          updateSession(sessionId, (currentSession) => ({
            ...currentSession,
            messages: currentSession.messages.map((message) => (
              message.id === assistantMessageId
                ? patchActiveAssistantVersion(message, { content: `Error: ${errorText}`, status: "error" })
                : message
            )),
            updatedAt: new Date().toISOString(),
          }));
          setLoadError(errorText || "Failed to generate image.");
        } else {
          updateSession(sessionId, (currentSession) => ({
            ...currentSession,
            messages: currentSession.messages.map((message) => (
              message.id === assistantMessageId
                ? patchActiveAssistantVersion(message, { status: "stopped" })
                : message
            )),
            updatedAt: new Date().toISOString(),
          }));
        }
      } finally {
        setIsSending(false);
        setStreamingMessageId("");
        setStreamingText("");
        setStreamingReasoning("");
        abortRef.current = null;
      }
      return;
    }

    try {
      const response = await fetch("/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "x-9r-dashboard-client": "1",
        },
        body: JSON.stringify({
          model: model.requestModel || model.id,
          messages: requestMessages,
          stream: true,
          reasoning_effort: thinkingLevel,
        }),
        signal: abortRef.current.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(textValue(errorData.error || errorData.message || `Request failed (${response.status})`));
      }

      const reader = response.body?.getReader();
      if (!reader) {
        const data = await response.json().catch(() => ({}));
        const msg = data?.choices?.[0]?.message || {};
        const rawContent = textValue(msg.content || data?.output_text || data?.error || data?.message || "");
        const rawReasoning = textValue(
          msg.reasoning_content
          || (typeof msg.reasoning === "string" ? msg.reasoning : msg.reasoning?.content)
          || ""
        );
        // Non-streaming fallback: still split <think> tags / Claude content blocks.
        const splitter = createThinkTagSplitter();
        const claude = readClaudeNativeParts(data);
        const split = splitter(rawContent);
        const fallbackReasoning = rawReasoning || claude.reasoning || split.reasoning || "";
        const fallbackText = split.content || claude.content || rawContent;
        updateSession(sessionId, (currentSession) => ({
          ...currentSession,
          messages: currentSession.messages.map((message) => (
            message.id === assistantMessageId
              ? patchActiveAssistantVersion(message, {
                  content: fallbackText,
                  reasoning: fallbackReasoning,
                  status: "done",
                })
              : message
          )),
          updatedAt: new Date().toISOString(),
        }));
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";
      let assistantText = "";
      let reasoningText = "";
      // Stateful <think> splitter — survives across SSE chunks.
      const thinkSplitter = createThinkTagSplitter();

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;

          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;

          try {
            const chunk = JSON.parse(payload);
            const { content, reasoning } = extractStreamParts(chunk, thinkSplitter);
            if (!content && !reasoning) continue;

            if (reasoning) {
              reasoningText += reasoning;
              setStreamingReasoning(reasoningText);
            }
            if (content) {
              assistantText += content;
              setStreamingText(assistantText);
            }

            updateSession(sessionId, (currentSession) => ({
              ...currentSession,
              messages: currentSession.messages.map((message) => (
                message.id === assistantMessageId
                  ? patchActiveAssistantVersion(message, {
                      content: assistantText || message.content,
                      reasoning: reasoningText || message.reasoning,
                      status: "streaming",
                    })
                  : message
              )),
              updatedAt: new Date().toISOString(),
            }));
          } catch {
            // Ignore malformed chunks.
          }
        }
      }

      updateSession(sessionId, (currentSession) => ({
        ...currentSession,
        messages: currentSession.messages.map((message) => (
          message.id === assistantMessageId
            ? patchActiveAssistantVersion(message, {
                content: assistantText || message.content,
                reasoning: reasoningText || message.reasoning,
                status: "done",
              })
            : message
        )),
        updatedAt: new Date().toISOString(),
      }));
      finalizeSessionTitle(sessionId, userText);
    } catch (error) {
      if (error.name !== "AbortError") {
        const errorText = textValue(error?.message || error);
        updateSession(sessionId, (currentSession) => ({
          ...currentSession,
          messages: currentSession.messages.map((message) => (
            message.id === assistantMessageId
              ? patchActiveAssistantVersion(message, {
                  content: message.content || `Error: ${errorText}`,
                  status: "error",
                })
              : message
          )),
          updatedAt: new Date().toISOString(),
        }));
        setLoadError(errorText || "Failed to send message.");
      } else {
        updateSession(sessionId, (currentSession) => ({
          ...currentSession,
          messages: currentSession.messages.map((message) => (
            message.id === assistantMessageId
              ? patchActiveAssistantVersion(message, { status: "stopped" })
              : message
          )),
          updatedAt: new Date().toISOString(),
        }));
      }
    } finally {
      setIsSending(false);
      setStreamingMessageId("");
      setStreamingText("");
      setStreamingReasoning("");
      abortRef.current = null;
    }
  };

  const handleKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSend) sendMessage();
    }
  };

  const handleSelectAssistantVersion = (messageId, versionIndex) => {
    if (!activeSessionId || isSending) return;
    updateSession(activeSessionId, (session) => ({
      ...session,
      messages: session.messages.map((message) => (
        message.id === messageId
          ? selectAssistantVersion(message, versionIndex)
          : message
      )),
      updatedAt: new Date().toISOString(),
    }));
  };

  const modelLabel = activeModel ? `${activeModel.name}` : "Select model";
  const modelSubLabel = activeModel
    ? activeModel.displayModel || activeModel.requestModel
    : "Choose from connected providers";
  const activeThinkingLevel = THINKING_LEVELS.find((level) => level.value === thinkingLevel) || THINKING_LEVELS[2];
  const isImageMode = mode === "image";
  const selectMode = (nextMode) => {
    modeManualRef.current = true;
    setMode(nextMode);
  };

  return (
    <div className="lg-surface relative flex-1 flex flex-col h-full min-h-0 min-w-0 rounded-[22px] text-text-main overflow-hidden">
      <style dangerouslySetInnerHTML={{ __html: `
        .chat-markdown { word-break: break-word; }
        .chat-markdown p { margin-bottom: 0.75em; }
        .chat-markdown p:last-child { margin-bottom: 0; }
        .chat-markdown pre { background: var(--lg-inset-bg); padding: 1rem; border-radius: 0.75rem; overflow-x: auto; margin-top: 0.5em; margin-bottom: 0.75em; border: 1px solid var(--lg-border); }
        .chat-markdown code { font-family: ui-monospace, monospace; font-size: 0.875em; }
        .chat-markdown pre code { background: transparent; padding: 0; color: inherit; }
        .chat-markdown :not(pre) > code { background: var(--lg-inset-bg); padding: 0.15rem 0.35rem; border-radius: 0.35rem; border: 1px solid var(--lg-border); }
        .chat-markdown ul { list-style-type: disc; padding-left: 1.5em; margin-bottom: 0.75em; }
        .chat-markdown ol { list-style-type: decimal; padding-left: 1.5em; margin-bottom: 0.75em; }
        .chat-markdown li { margin-bottom: 0.25em; }
        .chat-markdown a { color: var(--color-primary); text-decoration: underline; text-underline-offset: 2px; }
        .chat-markdown h1, .chat-markdown h2, .chat-markdown h3, .chat-markdown h4 { font-weight: 600; margin-top: 1.5em; margin-bottom: 0.5em; line-height: 1.3; }
        .chat-markdown h1 { font-size: 1.5em; }
        .chat-markdown h2 { font-size: 1.3em; }
        .chat-markdown h3 { font-size: 1.1em; }
        .chat-markdown blockquote { border-left: 3px solid var(--lg-border); padding-left: 1em; opacity: 0.8; margin-bottom: 0.75em; }
      `}} />
      <div className="relative flex flex-1 h-full min-h-0 w-full flex-col">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4 py-3 lg:px-5">
          <div ref={modelMenuTriggerRef} className="relative">
            <button
              type="button"
              aria-expanded={modelMenuOpen}
              aria-haspopup="menu"
              aria-controls="chat-model-menu"
              onClick={() => setModelMenuOpen((value) => {
                if (value) {
                  setModelSearch("");
                  setModelProviderFilter("all");
                } else {
                  setHistoryOpen(false);
                }
                return !value;
              })}
              className="lg-inset lg-interactive flex items-center gap-3 rounded-[14px] px-3.5 py-2 text-left max-w-[min(360px,62vw)]"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-primary/12 text-primary">
                <span className="material-symbols-outlined text-[18px]">smart_toy</span>
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-semibold text-text-main">{modelLabel}</span>
                  <span className="material-symbols-outlined shrink-0 text-[18px] text-text-muted">expand_more</span>
                </div>
                <p className="truncate text-[11px] font-mono text-text-muted">{modelSubLabel}</p>
              </div>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <div ref={historyButtonRef}>
              <Button
                variant="secondary"
                size="sm"
                icon="history"
                aria-expanded={historyOpen}
                aria-haspopup="dialog"
                aria-controls="chat-history-menu"
                onClick={() => setHistoryOpen((value) => {
                  if (!value) setModelMenuOpen(false);
                  return !value;
                })}
              >
                History
                {sessionItems.length > 0 ? (
                  <span className="ml-0.5 rounded-full bg-black/[0.07] dark:bg-white/10 px-1.5 py-0.5 text-[10px] leading-none tabular-nums">
                    {sessionItems.length}
                  </span>
                ) : null}
              </Button>
            </div>
            <Button variant="primary" size="sm" icon="add" onClick={handleNewChat} disabled={!activeModel}>
              New chat
            </Button>
          </div>
        </div>

        {modelMenuOpen ? (
          <div
            id="chat-model-menu"
            ref={modelMenuRef}
            role="menu"
            className="lg-menu absolute left-4 top-[68px] z-30 flex max-h-[calc(100%-80px)] w-[min(540px,calc(100%-2rem))] flex-col overflow-hidden rounded-[18px] border border-border lg:left-5"
          >
            <div className="shrink-0 border-b border-border-subtle p-3 space-y-2.5">
              <div className="lg-inset flex items-center gap-2 rounded-[12px] px-3 py-1.5 focus-within:border-primary/45">
                <span className="material-symbols-outlined text-[18px] text-text-muted">search</span>
                <input
                  autoFocus
                  value={modelSearch}
                  onChange={(event) => setModelSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setModelMenuOpen(false);
                      setModelSearch("");
                      setModelProviderFilter("all");
                    }
                  }}
                  placeholder="Search model or provider…"
                  className="w-full border-0 rounded-none bg-transparent text-sm text-text-main shadow-none outline-none focus:border-0 focus:bg-transparent focus:shadow-none focus:outline-none placeholder:text-text-muted"
                />
                <span className="shrink-0 text-[11px] font-medium tabular-nums text-text-muted">
                  {visibleModelCount}
                </span>
                {modelSearch ? (
                  <button
                    type="button"
                    onClick={() => setModelSearch("")}
                    className="text-text-muted hover:text-text-main"
                    aria-label="Clear search"
                  >
                    <span className="material-symbols-outlined text-[18px]">close</span>
                  </button>
                ) : null}
              </div>

              {providerGroups.length > 1 ? (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scroll-thin-x">
                  <button
                    type="button"
                    onClick={() => setModelProviderFilter("all")}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                      modelProviderFilter === "all"
                        ? "border-primary/45 bg-primary/12 text-primary font-semibold"
                        : "border-border bg-black/[0.02] dark:bg-white/[0.04] text-text-muted hover:text-text-main hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                    }`}
                  >
                    <span>All</span>
                    <span className="text-[10px] opacity-80 tabular-nums">{totalMatchingModels}</span>
                  </button>
                  {providerGroups.map((group) => {
                    const isSelected = modelProviderFilter === group.providerId;
                    const count = filteredProviderGroups.find((item) => item.providerId === group.providerId)?.models.length || 0;
                    return (
                      <button
                        key={group.providerId}
                        type="button"
                        onClick={() => setModelProviderFilter(group.providerId)}
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                          isSelected
                            ? "border-primary/45 bg-primary/12 text-primary font-semibold"
                            : "border-border bg-black/[0.02] dark:bg-white/[0.04] text-text-muted hover:text-text-main hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                        }`}
                      >
                        <span className="max-w-[140px] truncate">{group.providerName}</span>
                        <span className="text-[10px] opacity-80 tabular-nums">{count}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 pb-3 space-y-2.5 custom-scrollbar overscroll-contain">
              {visibleProviderGroups.length === 0 ? (
                <div className="lg-inset rounded-[14px] border border-dashed border-border px-4 py-6 text-center text-sm text-text-muted space-y-2">
                  <p>No models match{modelSearch ? ` “${modelSearch}”` : ""}.</p>
                  {modelProviderFilter !== "all" && totalMatchingModels > 0 ? (
                    <button
                      type="button"
                      onClick={() => setModelProviderFilter("all")}
                      className="text-xs font-medium text-primary underline underline-offset-2 hover:opacity-80"
                    >
                      Show matches across all providers
                    </button>
                  ) : null}
                </div>
              ) : visibleProviderGroups.map((group) => (
                <div key={group.providerId} className="space-y-1">
                  {modelProviderFilter === "all" ? (
                    <div className="flex items-center justify-between px-2 py-0.5">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">{group.providerName}</p>
                      <Badge size="sm" variant="default">{group.models.length}</Badge>
                    </div>
                  ) : null}
                  <div className="flex flex-col gap-0.5">
                    {group.models.map((model) => {
                      const isActive = model.id === activeModelId;
                      return (
                        <button
                          key={model.id}
                          type="button"
                          onClick={() => handleSelectModel(model.id)}
                          className={`group flex w-full items-center justify-between gap-3 rounded-[11px] border px-2.5 py-2 text-left transition ${
                            isActive
                              ? "border-primary/45 bg-primary/10"
                              : "border-transparent hover:border-border/70 hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium text-text-main">{model.name}</p>
                            <p className="truncate text-[11px] font-mono leading-tight text-text-muted">
                              {model.displayModel || model.requestModel}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {model.isImageGen ? (
                              <span className="rounded-md bg-black/[0.06] dark:bg-white/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                                Image
                              </span>
                            ) : null}
                            {isActive ? <span className="material-symbols-outlined text-[18px] text-primary">check_circle</span> : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {historyOpen ? (
          <div id="chat-history-menu" ref={historyMenuRef} role="dialog" aria-label="Recent chats" className="lg-menu absolute right-4 top-[68px] z-20 flex max-h-[calc(100%-80px)] w-[min(360px,calc(100%-2rem))] flex-col overflow-hidden rounded-[18px] border border-border p-2 lg:right-5">
            <div className="shrink-0 px-3 py-2">
              <p className="text-xs uppercase tracking-[0.22em] text-text-muted">Recent chats</p>
            </div>
            <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto p-1 custom-scrollbar overscroll-contain">
              {sessionItems.length === 0 ? (
                <div className="lg-inset rounded-[14px] border border-dashed border-border p-4 text-center text-sm text-text-muted">
                  No conversations yet.
                </div>
              ) : sessionItems.map((session) => {
                const isActive = session.id === activeSessionId;
                const latestMessage = [...(session.messages || [])].reverse().find((message) => message.role === "user") || session.messages?.[0];
                return (
                  <div
                    key={session.id}
                    className={`group flex items-center gap-2 rounded-[14px] border px-2 transition ${isActive ? "border-primary/45 bg-primary/10" : "border-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"}`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectSession(session.id)}
                      className="min-w-0 flex-1 py-3 pl-1 text-left"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-text-main">{session.title}</p>
                          <p className="mt-1 truncate text-xs text-text-muted">{textValue(latestMessage?.content) || "Empty chat"}</p>
                        </div>
                        <span className="text-[10px] text-text-muted shrink-0">{formatRelativeTime(session.updatedAt)}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteSession(session.id)}
                      className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted opacity-0 transition hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100"
                      aria-label="Delete conversation"
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {loadError ? (
          <div className="mx-4 mt-3 rounded-[16px] border border-rose-500/25 bg-rose-500/10 px-4 py-3 text-rose-600 dark:text-rose-200 lg:mx-6">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-[20px]">error</span>
              <p className="text-sm leading-6">{loadError}</p>
            </div>
          </div>
        ) : null}

        <div className="flex flex-1 flex-col min-h-0">
          <div
            ref={messagesScrollRef}
            onScroll={handleMessagesScroll}
            onWheel={handleMessagesWheel}
            onTouchStart={handleMessagesTouchStart}
            className="flex-1 overflow-y-auto pt-4 pb-8 custom-scrollbar"
          >
            {currentMessages.length === 0 ? (
              <div className="flex min-h-full items-center justify-center px-4 py-8 text-center">
                <div className="max-w-lg space-y-4">
                  <div className="mx-auto flex size-14 items-center justify-center rounded-[18px] border border-primary/20 bg-primary/12 text-primary">
                    <span className="material-symbols-outlined text-[28px]">chat</span>
                  </div>
                  <div className="space-y-2">
                    <h2 className="text-xl font-semibold tracking-tight text-text-main">Start a conversation</h2>
                    <p className="text-sm leading-6 text-text-muted">
                      Simple chat interface to interact with any AI model from connected providers. Select a model and start chatting!
                    </p>
                  </div>
                  {activeModel ? (
                    <div className="pt-1">
                      <span className="lg-inset inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs text-text-muted">
                        <span className="size-2 rounded-full bg-emerald-500" aria-hidden="true" />
                        <span className="font-mono text-text-main">{activeModel.displayModel || activeModel.name}</span>
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div ref={messagesContentRef} className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 lg:px-6">
              {currentMessages.map((message) => {
                const isUser = message.role === "user";
                const isAssistant = message.role === "assistant";
                const isStreaming = isAssistant && message.id === streamingMessageId && message.status === "streaming";
                const content = textValue(message.content) || (isAssistant ? streamingText : "");
                const reasoning = isAssistant
                  ? (textValue(message.reasoning) || (message.id === streamingMessageId ? streamingReasoning : ""))
                  : "";
                const reasoningOpen = expandedReasoning[message.id] ?? isStreaming;
                const assistantVersions = isAssistant ? getAssistantVersions(message) : [];
                const activeVersionIndex = isAssistant
                  ? getActiveAssistantVersionIndex(message)
                  : -1;
                const showAssistantActions = isAssistant && message.status !== "streaming";

                return (
                  <div key={message.id} className={`flex w-full ${isUser ? "justify-end" : "justify-start"}`}>
                    <div className={`max-w-[min(88%,42rem)] ${isUser ? "rounded-[22px] rounded-br-[6px] border border-primary/20 bg-primary/12 px-4 py-3 text-text-main" : "text-text-main"}`}>
                      <div className="mb-1.5 flex items-center gap-2">
                        {isAssistant ? (
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary">
                            <span className="material-symbols-outlined text-[13px]">smart_toy</span>
                          </span>
                        ) : null}
                        <span className="text-xs font-semibold text-text-muted">{isUser ? "You" : activeModel?.name || "Assistant"}</span>
                      </div>

                      {message.attachments?.length ? (
                        <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 mt-2">
                          {message.attachments.map((attachment) => (
                            <button
                              key={attachment.id}
                              type="button"
                              onClick={() => setPreviewImage(attachment.dataUrl)}
                              className="overflow-hidden rounded-[16px] border border-border bg-surface-2 transition hover:border-primary/40"
                            >
                              <img src={attachment.dataUrl} alt={attachment.name} className="h-28 w-full object-cover" loading="lazy" decoding="async" />
                            </button>
                          ))}
                        </div>
                      ) : null}

                      {reasoning ? (
                        <div className="lg-inset mb-2.5 overflow-hidden rounded-[14px]">
                          <button
                            type="button"
                            onClick={() => setExpandedReasoning((prev) => ({ ...prev, [message.id]: !reasoningOpen }))}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-text-muted transition hover:bg-black/[0.03] dark:hover:bg-white/[0.04] hover:text-text-main"
                          >
                            <span className="material-symbols-outlined text-[16px] text-primary">psychology</span>
                            <span>{isStreaming ? "Thinking…" : "Thinking"}</span>
                            <span className={`material-symbols-outlined ml-auto text-[18px] text-text-muted transition-transform ${reasoningOpen ? "rotate-180" : ""}`}>expand_more</span>
                          </button>
                          {reasoningOpen ? (
                            <div className="chat-markdown border-t border-border-subtle px-3 py-2 text-[13px] leading-6 text-text-muted">
                              <div dangerouslySetInnerHTML={{ __html: renderMarkdown(reasoning) }} />
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      <div className="chat-markdown text-[15px] leading-7">
                        <div dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }} />
                        {isAssistant && isStreaming && !streamingText && !message.images?.length ? <span className="inline-block animate-pulse mt-2">▋</span> : null}
                      </div>

                      {isAssistant && isStreaming && !message.images?.length && message.status !== "error" && mode === "image" ? (
                        <div className="mt-1 flex items-center gap-2 text-xs text-text-muted">
                          <span className="material-symbols-outlined text-[16px] animate-spin">progress_activity</span>
                          <span>Generating image…</span>
                        </div>
                      ) : null}

                      {message.images?.length ? (
                        <div className="mt-2 grid gap-2 sm:grid-cols-2">
                          {message.images.map((src, index) => (
                            <div key={index} className="lg-inset overflow-hidden rounded-[16px]">
                              <button type="button" onClick={() => setPreviewImage(src)} className="block w-full transition hover:opacity-90">
                                <img src={src} alt={`Generated ${index + 1}`} className="w-full object-contain" />
                              </button>
                              <div className="flex items-center justify-end border-t border-border-subtle px-2 py-1.5">
                                <button
                                  type="button"
                                  onClick={() => downloadImage(src, `image-${index + 1}.png`)}
                                  className="inline-flex items-center gap-1 text-[11px] text-text-muted transition hover:text-text-main"
                                >
                                  <span className="material-symbols-outlined text-[14px]">download</span>
                                  Download
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {showAssistantActions ? (
                        <div className="mt-2 inline-flex w-fit items-center justify-start gap-0.5 text-text-muted">
                          {assistantVersions.length > 1 ? (
                            <>
                              <button
                                type="button"
                                onClick={() => handleSelectAssistantVersion(message.id, activeVersionIndex - 1)}
                                disabled={isSending || activeVersionIndex <= 0}
                                className="flex size-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-text-main disabled:cursor-default disabled:opacity-25"
                                title="Previous version"
                                aria-label="Previous version"
                              >
                                <span className="material-symbols-outlined text-[20px]">chevron_left</span>
                              </button>
                              <span className="min-w-9 text-center text-xs font-medium tabular-nums text-text-muted">
                                {activeVersionIndex + 1}/{assistantVersions.length}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleSelectAssistantVersion(message.id, activeVersionIndex + 1)}
                                disabled={isSending || activeVersionIndex >= assistantVersions.length - 1}
                                className="flex size-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-text-main disabled:cursor-default disabled:opacity-25"
                                title="Next version"
                                aria-label="Next version"
                              >
                                <span className="material-symbols-outlined text-[20px]">chevron_right</span>
                              </button>
                              <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
                            </>
                          ) : null}
                          {content ? (
                            <button
                              type="button"
                              onClick={() => copy(content, message.id)}
                              className="flex size-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-text-main"
                              title={copied === message.id ? "Copied" : "Copy Markdown"}
                              aria-label={copied === message.id ? "Copied" : "Copy Markdown"}
                            >
                              <span className="material-symbols-outlined text-[17px]">
                                {copied === message.id ? "check" : "content_copy"}
                              </span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => sendMessage({ retryMessageId: message.id })}
                            disabled={isSending}
                            className="flex size-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-text-main disabled:cursor-not-allowed disabled:opacity-40"
                            title="Retry response"
                            aria-label="Retry response"
                          >
                            <span className="material-symbols-outlined text-[18px]">refresh</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="relative shrink-0 border-t border-border-subtle bg-black/[0.015] dark:bg-white/[0.015] px-4 pt-3 pb-3 lg:px-6">
            {showScrollToBottom && currentMessages.length > 0 ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+12px)] z-10 flex justify-center px-4">
                <button
                  type="button"
                  onClick={handleJumpToBottom}
                  aria-label="Scroll to latest message"
                  title="Scroll to latest message"
                  className={`pointer-events-auto lg-glass-strong lg-materialize flex size-9 items-center justify-center rounded-full shadow-lg transition-all duration-150 hover:scale-105 hover:border-primary/45 hover:text-primary active:scale-95 ${
                    isSending
                      ? "border-primary/40 text-primary"
                      : "text-text-main"
                  }`}
                >
                  <span className="material-symbols-outlined text-[20px] leading-none">arrow_downward</span>
                </button>
              </div>
            ) : null}
            <div className="mx-auto w-full max-w-3xl">
              <div className="lg-inset rounded-[22px] px-3.5 pt-3 pb-2.5 transition-all focus-within:border-primary/45 focus-within:ring-2 focus-within:ring-primary/15">
                {attachments.length > 0 ? (
                  <div className="mb-2 flex flex-wrap gap-2 px-1">
                    {attachments.map((attachment) => (
                      <div key={attachment.id} className="group relative overflow-hidden rounded-[14px] border border-border bg-surface">
                        <button type="button" onClick={() => setPreviewImage(attachment.dataUrl)} className="block">
                          <img src={attachment.dataUrl} alt={attachment.name} className="h-16 w-16 object-cover transition group-hover:opacity-80" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeAttachment(attachment.id)}
                          className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full bg-black/60 text-white/80 opacity-0 transition hover:bg-black/80 hover:text-white group-hover:opacity-100"
                          aria-label="Remove attachment"
                        >
                          <span className="material-symbols-outlined text-[14px]">close</span>
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <textarea
                  ref={textareaRef}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  placeholder={isImageMode ? "Describe an image to generate" : "Message AI"}
                  rows={1}
                  className="block w-full resize-none border-0 rounded-none bg-transparent px-2 text-[15px] leading-6 text-text-main shadow-none outline-none focus:border-0 focus:bg-transparent focus:shadow-none focus:outline-none placeholder:text-text-muted custom-scrollbar max-h-[84px] overflow-y-hidden"
                />

                <div className="mt-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label="Attach files"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!activeModel || loadingData}
                      className="flex size-8 items-center justify-center rounded-full text-text-muted transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07] hover:text-text-main disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <span className="material-symbols-outlined text-[20px]">attach_file</span>
                    </button>
                    <input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={handleAttachFiles} />
                    <div className="lg-inset flex items-center gap-0.5 rounded-full p-0.5">
                      <button
                        type="button"
                        onClick={() => selectMode("chat")}
                        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition ${!isImageMode ? "lg-nav-active text-text-main" : "text-text-muted hover:text-text-main"}`}
                        title="Chat mode"
                      >
                        <span className={`material-symbols-outlined text-[16px] ${!isImageMode ? "text-primary" : ""}`}>chat</span>
                        <span>Chat</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => selectMode("image")}
                        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition ${isImageMode ? "lg-nav-active text-text-main" : "text-text-muted hover:text-text-main"}`}
                        title="Image generation mode"
                      >
                        <span className={`material-symbols-outlined text-[16px] ${isImageMode ? "text-primary" : ""}`}>image</span>
                        <span>Image</span>
                      </button>
                    </div>

                    {!isImageMode ? (
                    <div ref={thinkingMenuRef} className="relative">
                      <button
                        type="button"
                        onClick={() => setThinkingMenuOpen((value) => !value)}
                        className="flex items-center gap-1.5 rounded-full border border-border bg-black/[0.02] dark:bg-white/[0.04] px-3 py-1.5 text-xs text-text-muted transition hover:bg-black/[0.05] dark:hover:bg-white/[0.08] hover:text-text-main"
                        title="Thinking effort"
                      >
                        <span className="material-symbols-outlined text-[16px]">{activeThinkingLevel.icon}</span>
                        <span className="font-medium">{activeThinkingLevel.label}</span>
                        <span className="material-symbols-outlined text-[16px] text-text-muted">expand_less</span>
                      </button>

                      {thinkingMenuOpen ? (
                        <div className="lg-menu absolute bottom-[calc(100%+8px)] left-0 z-30 w-52 overflow-hidden rounded-[16px] border border-border p-1.5">
                          <p className="px-3 py-2 text-[10px] uppercase tracking-[0.22em] text-text-muted">Thinking effort</p>
                          {THINKING_LEVELS.map((level) => {
                            const isActive = level.value === thinkingLevel;
                            return (
                              <button
                                key={level.value}
                                type="button"
                                onClick={() => {
                                  setThinkingLevel(level.value);
                                  setThinkingMenuOpen(false);
                                }}
                                className={`flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-left text-sm transition ${isActive ? "bg-primary/10 text-text-main" : "text-text-muted hover:bg-black/[0.04] dark:hover:bg-white/[0.05] hover:text-text-main"}`}
                              >
                                <span className={`material-symbols-outlined text-[18px] ${isActive ? "text-primary" : ""}`}>{level.icon}</span>
                                <span className="flex-1 font-medium">{level.label}</span>
                                {isActive ? <span className="material-symbols-outlined text-[18px] text-primary">check</span> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                    ) : null}

                    <span className="hidden sm:inline text-xs font-medium text-text-muted truncate max-w-[140px]">{activeModel ? activeModel.name : "No model"}</span>
                  </div>

                  <div className="flex items-center gap-2">
                    {isSending ? (
                      <button type="button" aria-label="Stop generating" onClick={handleStop} className="flex size-8 items-center justify-center rounded-full border border-rose-500/25 bg-rose-500/15 text-rose-500 transition hover:bg-rose-500/25">
                        <span className="material-symbols-outlined text-[16px]">stop</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label="Send message"
                      onClick={() => sendMessage()}
                      disabled={!canSend}
                      className={`flex size-8 items-center justify-center rounded-full transition ${canSend ? "bg-primary text-white shadow-sm shadow-primary/25 hover:bg-primary-hover active:scale-95" : "bg-black/[0.06] dark:bg-white/[0.08] text-text-muted/60 cursor-not-allowed"}`}
                    >
                      <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
                    </button>
                  </div>
                </div>
              </div>

              <p className="mt-2 text-center text-[11px] text-text-muted/80">
                Model list is filtered from connected providers.
              </p>
            </div>
          </div>
        </div>
      </div>

      {previewImage ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => setPreviewImage("")}
        >
          <button
            type="button"
            onClick={() => setPreviewImage("")}
            className="absolute right-4 top-4 flex size-10 items-center justify-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20 hover:text-white"
            aria-label="Close preview"
          >
            <span className="material-symbols-outlined text-[22px]">close</span>
          </button>
          <img
            src={previewImage}
            alt="Preview"
            onClick={(event) => event.stopPropagation()}
            className="max-h-[92vh] max-w-[92vw] rounded-[18px] object-contain shadow-2xl shadow-black/60"
          />
          <a
            href={previewImage}
            download="image.png"
            onClick={(event) => event.stopPropagation()}
            className="absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-white/10 px-4 py-2 text-xs text-white/80 transition hover:bg-white/20 hover:text-white"
          >
            <span className="material-symbols-outlined text-[16px]">download</span>
            Download
          </a>
        </div>
      ) : null}
    </div>
  );
}
