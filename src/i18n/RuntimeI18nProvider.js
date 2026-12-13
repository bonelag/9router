"use client";

import { useEffect, useReducer, useRef } from "react";
import { usePathname } from "next/navigation";
import { getCurrentLocale, initRuntimeI18n, onLocaleChange, translateNewContent } from "./runtime";
import { getPreferredLocale } from "./preference";

export function RuntimeI18nProvider({ children }) {
  const pathname = usePathname();
  // Re-render once translations land and whenever the locale changes, so
  // translate() calls inside components pick up the loaded dictionary.
  const [, rerender] = useReducer((n) => n + 1, 0);
  const initializedRef = useRef(false);

  useEffect(() => {
    let active = true;
    const preferred = getPreferredLocale();
    document.documentElement.lang = preferred;
    initRuntimeI18n().then(() => {
      initializedRef.current = true;
      if (active && preferred !== "en") rerender();
    }).catch(() => {});
    const unsubscribe = onLocaleChange(() => {
      if (active) rerender();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Translate newly mounted route DOM without refetching JSON or forcing a root rerender
  useEffect(() => {
    if (!pathname || !initializedRef.current) return;
    if (getCurrentLocale() === "en") return;
    const rafId = requestAnimationFrame(() => {
      translateNewContent();
    });
    return () => cancelAnimationFrame(rafId);
  }, [pathname]);

  return <>{children}</>;
}
