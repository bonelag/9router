"use client";

import { DEFAULT_LOCALE } from "./config";
import { getPreferredLocale } from "./preference";

let translationMap = {};
let hasTranslationEntries = false;
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];
const localeTranslationsCache = new Map();
const inFlightLocaleFetches = new Map();
let observerInstance = null;
let isTranslating = false;

// Load translation map with in-memory cache + in-flight deduplication
async function loadTranslations(locale) {
  if (!locale || locale === "en") {
    translationMap = {};
    hasTranslationEntries = false;
    return;
  }

  if (localeTranslationsCache.has(locale)) {
    translationMap = localeTranslationsCache.get(locale);
    hasTranslationEntries = Object.keys(translationMap).length > 0;
    return;
  }

  if (inFlightLocaleFetches.has(locale)) {
    translationMap = await inFlightLocaleFetches.get(locale);
    hasTranslationEntries = Object.keys(translationMap).length > 0;
    return;
  }

  const fetchPromise = (async () => {
    try {
      const response = await fetch(`/i18n/literals/${locale}.json`);
      const data = await response.json();
      const map = data && typeof data === "object" ? data : {};
      localeTranslationsCache.set(locale, map);
      return map;
    } catch (err) {
      console.error("Failed to load translations:", err);
      return {};
    } finally {
      inFlightLocaleFetches.delete(locale);
    }
  })();

  inFlightLocaleFetches.set(locale, fetchPromise);
  translationMap = await fetchPromise;
  hasTranslationEntries = Object.keys(translationMap).length > 0;
}

// Attributes translated in place; text nodes alone miss tooltips, placeholders
// and accessible labels.
export const TRANSLATABLE_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"];

// Source values live on the element itself (a symbol prop React leaves alone),
// so a locale switch can restore them before translating again.
const ATTRIBUTE_STATE = Symbol("i18nAttributeOriginals");

// Translate text - exported for use in components
export function translate(text) {
  if (!text || typeof text !== "string") return text;
  const core = text.trim();
  if (!core) return text;
  if (currentLocale === "en") return text;
  const hit = translationMap[core];
  if (!hit) return text;
  const start = text.indexOf(core);
  return text.slice(0, start) + hit + text.slice(start + core.length);
}

function hasActiveTranslations() {
  return currentLocale !== "en" && hasTranslationEntries;
}

function withMutationGuard(fn) {
  isTranslating = true;
  try {
    return fn();
  } finally {
    if (observerInstance) {
      observerInstance.takeRecords();
    }
    isTranslating = false;
  }
}

// Translate one attribute, remembering its source value so locale switches and
// React re-renders stay idempotent.
function processAttribute(element, name, skipAncestorCheck = false) {
  if (!element || typeof element.hasAttribute !== "function" || !element.hasAttribute(name)) return;

  if (!skipAncestorCheck && element.closest?.("[data-i18n-skip]")) return;

  const current = element.getAttribute(name);
  if (!current || !current.trim()) return;

  const state = element[ATTRIBUTE_STATE] || (element[ATTRIBUTE_STATE] = {});

  const original = state[name];
  const isOurTranslation = original != null && current === translate(original);
  if (original == null || (current !== original && !isOurTranslation)) {
    state[name] = current;
  }

  const translated = translate(state[name]);
  if (translated !== current) element.setAttribute(name, translated);
}

// Put every translated attribute back to its source text before reloading.
function restoreAttributes() {
  const selector = TRANSLATABLE_ATTRIBUTES.map((attr) => `[${attr}]`).join(",");
  document.querySelectorAll(selector).forEach((el) => {
    const state = el[ATTRIBUTE_STATE];
    if (!state) return;
    TRANSLATABLE_ATTRIBUTES.forEach((attr) => {
      if (state[attr] != null) el.setAttribute(attr, state[attr]);
    });
  });
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter(cb => cb !== callback);
  };
}

const SKIP_SUBTREE_TAGS = new Set([
  "script", "style", "code", "pre", "noscript", "template",
]);

const SKIP_TEXT_PARENT_TAGS = new Set([
  "script", "style", "code", "pre",
  "colgroup", "table", "thead", "tbody", "tfoot", "tr",
  "select", "datalist", "optgroup",
]);

// Process text node
function processTextNode(node, skipAncestorCheck = false) {
  const current = node.nodeValue;
  if (!current || !current.trim()) return;

  // Skip if parent is script, style, code, or structural elements
  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  if (!skipAncestorCheck && parent.closest?.("[data-i18n-skip]")) {
    return;
  }

  // Icon font ligatures carry their glyph name as text; never translate those.
  if (parent.classList && parent.classList.contains("material-symbols-outlined")) return;

  const tagName = parent.tagName?.toLowerCase();
  if (SKIP_TEXT_PARENT_TAGS.has(tagName)) return;

  // React reuses text nodes and rewrites their value on re-render (a
  // characterData mutation, no childList event). When the current value is
  // neither our last translation nor the recorded original, it is fresh
  // source text — re-capture it as the new original before translating.
  const isOurTranslation = node._translated != null && current === node._translated;
  const isSameAsOriginal = current === node._originalText;
  if (!isOurTranslation && !isSameAsOriginal) {
    node._originalText = current;
  }
  if (node._originalText == null) node._originalText = current;

  // Translate from the recorded original so locale switches stay idempotent
  const translated = translate(node._originalText);
  node._translated = translated;

  // Only update if different to avoid unnecessary DOM mutations
  if (translated !== node.nodeValue) {
    node.nodeValue = translated;
  }
}

// Single-pass element + text subtree walker rejecting [data-i18n-skip] and non-translatable blocks
function processElement(element, { allowWhenEnglish = false } = {}) {
  if (!element) return;
  if (!allowWhenEnglish && !hasActiveTranslations()) return;
  if (element.closest?.("[data-i18n-skip]")) return;

  withMutationGuard(() => {
    for (let i = 0; i < TRANSLATABLE_ATTRIBUTES.length; i++) {
      processAttribute(element, TRANSLATABLE_ATTRIBUTES[i], true);
    }

    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.hasAttribute?.("data-i18n-skip")) return NodeFilter.FILTER_REJECT;
            const tag = node.tagName?.toLowerCase();
            if (SKIP_SUBTREE_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      }
    );

    const textNodes = [];
    const attrElements = [];
    let currentNode;
    while ((currentNode = walker.nextNode())) {
      if (currentNode.nodeType === Node.TEXT_NODE) {
        if (currentNode.nodeValue && currentNode.nodeValue.trim()) {
          textNodes.push(currentNode);
        }
      } else if (currentNode !== element) {
        for (let i = 0; i < TRANSLATABLE_ATTRIBUTES.length; i++) {
          if (currentNode.hasAttribute(TRANSLATABLE_ATTRIBUTES[i])) {
            attrElements.push(currentNode);
            break;
          }
        }
      }
    }

    for (let i = 0; i < textNodes.length; i++) {
      processTextNode(textNodes[i], true);
    }
    for (let i = 0; i < attrElements.length; i++) {
      const el = attrElements[i];
      for (let j = 0; j < TRANSLATABLE_ATTRIBUTES.length; j++) {
        processAttribute(el, TRANSLATABLE_ATTRIBUTES[j], true);
      }
    }
  });
}

// Initialize runtime i18n
export async function initRuntimeI18n() {
  if (typeof window === "undefined") return;

  currentLocale = getPreferredLocale();
  await loadTranslations(currentLocale);

  // Process existing DOM only when an active non-English dictionary exists
  if (hasActiveTranslations() && document.body) {
    processElement(document.body);
  }

  if (observerInstance || !document.body) return;

  // Watch for new nodes AND in-place text rewrites. React reuses text nodes on
  // re-render (only nodeValue changes → a characterData mutation with no
  // childList event), so observing childList alone leaves later-updated labels
  // untranslated.
  observerInstance = new MutationObserver((mutations) => {
    if (isTranslating || !hasActiveTranslations()) return;

    const textTargets = new Set();
    const attrTargets = new Map();
    const addedRoots = new Set();

    for (let i = 0; i < mutations.length; i++) {
      const mutation = mutations[i];
      if (mutation.type === "characterData") {
        textTargets.add(mutation.target);
        continue;
      }
      if (mutation.type === "attributes") {
        let attrs = attrTargets.get(mutation.target);
        if (!attrs) {
          attrs = new Set();
          attrTargets.set(mutation.target, attrs);
        }
        attrs.add(mutation.attributeName);
        continue;
      }
      const added = mutation.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node.nodeType === Node.ELEMENT_NODE) {
          addedRoots.add(node);
        } else if (node.nodeType === Node.TEXT_NODE) {
          textTargets.add(node);
        }
      }
    }

    // Drop element roots that are descendants of another added root in the same commit
    const topRoots = [];
    if (addedRoots.size > 0) {
      addedRoots.forEach((root) => {
        let parent = root.parentElement;
        while (parent) {
          if (addedRoots.has(parent)) return;
          parent = parent.parentElement;
        }
        topRoots.push(root);
      });
    }

    withMutationGuard(() => {
      for (let i = 0; i < topRoots.length; i++) {
        processElement(topRoots[i]);
      }
      textTargets.forEach((node) => {
        if (node.isConnected) processTextNode(node);
      });
      attrTargets.forEach((attrs, el) => {
        if (!el.isConnected) return;
        attrs.forEach((attr) => processAttribute(el, attr));
      });
    });
  });

  observerInstance.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRIBUTES,
  });
}

// Lightweight pass for client route transitions without refetching or forcing React rerenders
export function translateNewContent() {
  if (typeof window === "undefined" || !document.body) return;
  if (!hasActiveTranslations()) return;
  processElement(document.body);
}

// Reload translations when locale changes
export async function reloadTranslations() {
  currentLocale = getPreferredLocale();
  await loadTranslations(currentLocale);

  // Notify all registered callbacks (only needed on genuine locale switch)
  reloadCallbacks.forEach(callback => callback());

  if (typeof document !== "undefined" && document.body) {
    withMutationGuard(() => {
      // Restore attributes to their source text, then translate (or restore English text nodes)
      restoreAttributes();
      processElement(document.body, { allowWhenEnglish: true });
    });
  }
}

export function __clearLocaleCacheForTests() {
  localeTranslationsCache.clear();
  inFlightLocaleFetches.clear();
}
