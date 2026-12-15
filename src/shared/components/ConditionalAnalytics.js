"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { GoogleAnalytics } from "@next/third-parties/google";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const IDLE_TIMEOUT_MS = 4000;
const FALLBACK_DELAY_MS = 2500;
const emptySubscribe = () => () => {};
const getIsNonLocal = () =>
  typeof window !== "undefined" && !LOCAL_HOSTNAMES.has(window.location.hostname);
const getServerSnapshot = () => false;

export default function ConditionalAnalytics({ gaId }) {
  const isNonLocal = useSyncExternalStore(emptySubscribe, getIsNonLocal, getServerSnapshot);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!isNonLocal || !gaId) return;
    if ("requestIdleCallback" in window) {
      const id = window.requestIdleCallback(() => setReady(true), { timeout: IDLE_TIMEOUT_MS });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(() => setReady(true), FALLBACK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isNonLocal, gaId]);

  if (!isNonLocal || !ready || !gaId) return null;
  return <GoogleAnalytics gaId={gaId} />;
}
