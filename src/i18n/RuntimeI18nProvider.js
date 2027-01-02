"use client";

import { useEffect, useReducer, useRef } from "react";
import { usePathname } from "next/navigation";
import { getCurrentLocale, initRuntimeI18n, onLocaleChange, translateNewContent } from "./runtime";
import { getPreferredLocale } from "./preference";
import "./persian.css";

function syncDocumentLocale(locale) {
  const root = document.documentElement;
  if (locale === "fa") root.dir = "rtl";
  else if (root.lang === "fa") root.removeAttribute("dir");
  root.lang = locale;
}

export function RuntimeI18nProvider({ children }) {
  const pathname = usePathname();
  const lastPathRef = useRef(pathname);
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
    syncDocumentLocale(getPreferredLocale());
    const unsubscribe = onLocaleChange(() => {
      syncDocumentLocale(getCurrentLocale());
      if (active) rerender();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Translate newly mounted route DOM without refetching JSON or forcing a root rerender
  useEffect(() => {
    if (!pathname || lastPathRef.current === pathname) return;
    lastPathRef.current = pathname;
    if (!initializedRef.current) return;
    if (getCurrentLocale() === "en") return;
    let raf2;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        translateNewContent();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [pathname]);

  return <>{children}</>;
}
