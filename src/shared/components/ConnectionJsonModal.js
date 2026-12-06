"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import Modal from "@/shared/components/Modal";
import Button from "@/shared/components/Button";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

/**
 * Fetch localhost-only credentials/standard JSON for a connection.
 * Throws a readable error when blocked remotely or when the request fails.
 */
export async function fetchConnectionCredentials(connectionId, signal) {
  const res = await fetch(`/api/providers/${connectionId}/credentials`, {
    cache: "no-store",
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load credentials (${res.status})`);
  }
  return data;
}

export function buildJsonDownloadName(connection) {
  const rawParts = [
    connection?.provider || "provider",
    connection?.name || connection?.email || connection?.id || "connection",
  ];
  const slug = rawParts
    .map((part) => String(part).trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("-");
  return `${slug || "provider-connection"}.json`;
}

export function downloadJsonPayload(filename, payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/**
 * Shared viewer panel used both inside ConnectionJsonModal and inline inside EditConnectionModal.
 */
export function StandardJsonPanel({ connection, maxHeightClass = "max-h-[52vh]" }) {
  const [state, setState] = useState({ id: null, data: null, error: "" });
  const { copied, copy } = useCopyToClipboard();
  const targetId = connection?.id || null;

  useEffect(() => {
    if (!targetId) return;
    const controller = new AbortController();

    fetchConnectionCredentials(targetId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setState({ id: targetId, data: res.standardJson ?? {}, error: "" });
      })
      .catch((err) => {
        if (controller.signal.aborted || err?.name === "AbortError") return;
        setState({
          id: targetId,
          data: null,
          error: err?.message || "Failed to load JSON",
        });
      });

    return () => controller.abort();
  }, [targetId]);

  const loading = Boolean(targetId) && state.id !== targetId;
  const error = loading ? "" : state.error;
  const standardJson = loading || error ? null : state.data;
  const formattedJson = standardJson ? JSON.stringify(standardJson, null, 2) : "";

  return (
    <div className="flex flex-col gap-3">
      {loading && (
        <div className="rounded-lg border border-border-subtle bg-sidebar/50 p-4 text-xs text-text-muted">
          Loading standard JSON...
        </div>
      )}

      {!loading && error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-500">
          {error}
        </div>
      )}

      {!loading && !error && standardJson && (
        <>
          <pre
            className={`${maxHeightClass} w-full overflow-auto rounded-lg border border-border-subtle bg-sidebar/60 p-3 font-mono text-xs leading-relaxed text-text-main whitespace-pre-wrap break-all select-all`}
          >
            {formattedJson}
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              icon={copied === "json" ? "check" : "content_copy"}
              onClick={() => copy(formattedJson, "json")}
            >
              {copied === "json" ? "Copied" : "Copy JSON"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              icon="download"
              onClick={() => downloadJsonPayload(buildJsonDownloadName(connection), formattedJson)}
            >
              Download JSON
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

StandardJsonPanel.propTypes = {
  connection: PropTypes.shape({
    id: PropTypes.string,
    provider: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
  }),
  maxHeightClass: PropTypes.string,
};

export default function ConnectionJsonModal({ isOpen, connection, onClose }) {
  if (!connection) return null;

  const titleLabel = connection.name || connection.email || connection.provider || "Connection";

  return (
    <Modal isOpen={isOpen} size="lg" title={`Standard JSON · ${titleLabel}`} onClose={onClose}>
      <div className="flex flex-col gap-4">
        <p className="text-xs text-text-muted">
          Standard credential JSON for this connection (localhost only).
        </p>
        {isOpen && <StandardJsonPanel connection={connection} />}
        <div className="flex justify-end">
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}

ConnectionJsonModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  connection: PropTypes.shape({
    id: PropTypes.string,
    provider: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
  }),
  onClose: PropTypes.func.isRequired,
};
