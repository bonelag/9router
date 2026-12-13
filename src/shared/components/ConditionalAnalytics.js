"use client";

import { useSyncExternalStore } from "react";
import { GoogleAnalytics } from "@next/third-parties/google";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const emptySubscribe = () => () => {};
const getIsNonLocal = () =>
  typeof window !== "undefined" && !LOCAL_HOSTNAMES.has(window.location.hostname);
const getServerSnapshot = () => false;

export default function ConditionalAnalytics({ gaId }) {
  const enabled = useSyncExternalStore(emptySubscribe, getIsNonLocal, getServerSnapshot);

  if (!enabled || !gaId) return null;
  return <GoogleAnalytics gaId={gaId} />;
}
