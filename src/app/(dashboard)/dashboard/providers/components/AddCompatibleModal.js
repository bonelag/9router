"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Input, Modal, Select } from "@/shared/components";
import { buildCustomProviderHeaders } from "@/shared/utils/customProviderHeaders";

const VARIANT_CONFIG = {
  openai: {
    title: "Add OpenAI Compatible",
    type: "openai-compatible",
    defaultBaseUrl: "https://api.openai.com/v1",
    namePlaceholder: "OpenAI Compatible (Prod)",
    prefixPlaceholder: "oc-prod",
    baseUrlHint: "Use the base URL (ending in /v1) for your OpenAI-compatible API.",
    modelIdPlaceholder: "e.g. gpt-4, claude-3-opus",
    errorLabel: "OpenAI Compatible",
    hasApiType: true,
  },
  anthropic: {
    title: "Add Anthropic Compatible",
    type: "anthropic-compatible",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    namePlaceholder: "Anthropic Compatible (Prod)",
    prefixPlaceholder: "ac-prod",
    baseUrlHint: "Use the base URL (ending in /v1) for your Anthropic-compatible API. The system will append /messages.",
    modelIdPlaceholder: "e.g. claude-3-opus",
    errorLabel: "Anthropic Compatible",
    hasApiType: false,
  },
};

const API_TYPE_OPTIONS = [
  { value: "chat", label: "Chat Completions" },
  { value: "responses", label: "Responses API" },
];

function AddCompatibleModal({ variant, isOpen, onClose, onCreated }) {
  const config = VARIANT_CONFIG[variant];
  const initialFormData = () => ({
    name: "",
    prefix: "",
    ...(config.hasApiType ? { apiType: "chat" } : {}),
    baseUrl: config.defaultBaseUrl,
    customUserAgent: "",
    customHeaders: [],
  });

  const [formData, setFormData] = useState(initialFormData);
  const [submitting, setSubmitting] = useState(false);
  const [checkKey, setCheckKey] = useState("");
  const [checkModelId, setCheckModelId] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);

  const resetModalState = () => {
    setFormData(initialFormData());
    setCheckKey("");
    setCheckModelId("");
    setValidationResult(null);
  };

  const handleClose = () => {
    resetModalState();
    onClose();
  };

  const handleSubmit = async () => {
    if (!formData.name.trim() || !formData.prefix.trim() || !formData.baseUrl.trim()) return;
    setSubmitting(true);
    try {
      const customHeaders = buildCustomProviderHeaders(
        formData.customUserAgent,
        formData.customHeaders
      );
      const shouldSaveInitialKey = validationResult?.valid === true && !!checkKey.trim();

      const res = await fetch("/api/provider-nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: formData.name,
          prefix: formData.prefix,
          ...(config.hasApiType ? { apiType: formData.apiType } : {}),
          baseUrl: formData.baseUrl,
          type: config.type,
          headersEnabled: true,
          customHeaders,
          ...(shouldSaveInitialKey
            ? {
                initialApiKey: checkKey.trim(),
                initialTestStatus: "active",
                ...(checkModelId.trim() ? { initialDefaultModel: checkModelId.trim() } : {}),
              }
            : {}),
        }),
      });
      const data = await res.json();
      if (res.ok) {
        onCreated(data.node, data.connection || null);
        resetModalState();
      }
    } catch (error) {
      console.log(`Error creating ${config.errorLabel} node:`, error);
    } finally {
      setSubmitting(false);
    }
  };

  const handleValidate = async () => {
    setValidating(true);
    try {
      const customHeaders = buildCustomProviderHeaders(
        formData.customUserAgent,
        formData.customHeaders
      );

      const res = await fetch("/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: formData.baseUrl,
          apiKey: checkKey,
          type: config.type,
          modelId: checkModelId.trim() || undefined,
          headersEnabled: true,
          customHeaders,
        }),
      });
      const data = await res.json();
      setValidationResult(data);
    } catch {
      setValidationResult({ valid: false, error: "Network error" });
    } finally {
      setValidating(false);
    }
  };

  const renderValidationResult = () => {
    if (!validationResult) return null;
    const { valid, error, method } = validationResult;
    if (valid) {
      return (
        <>
          <Badge variant="success">Valid</Badge>
          {method === "chat" && (
            <span className="text-sm text-text-muted">(via inference test)</span>
          )}
          <span className="text-xs text-emerald-600 dark:text-emerald-400">
            Will be saved as API key #1
          </span>
        </>
      );
    }
    return (
      <div className="flex flex-col gap-1">
        <Badge variant="error">Invalid</Badge>
        {error && <span className="text-sm text-red-500">{error}</span>}
      </div>
    );
  };

  return (
    <Modal isOpen={isOpen} title={config.title} onClose={handleClose}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={config.namePlaceholder}
          hint="Required. A friendly label for this node."
        />
        <Input
          label="Prefix"
          value={formData.prefix}
          onChange={(e) => setFormData({ ...formData, prefix: e.target.value })}
          placeholder={config.prefixPlaceholder}
          hint="Required. Used as the provider prefix for model IDs."
        />
        {config.hasApiType && (
          <Select
            label="API Type"
            options={API_TYPE_OPTIONS}
            value={formData.apiType}
            onChange={(e) => {
              setFormData({ ...formData, apiType: e.target.value, baseUrl: config.defaultBaseUrl });
              setValidationResult(null);
            }}
          />
        )}
        <Input
          label="Base URL"
          value={formData.baseUrl}
          onChange={(e) => {
            setFormData({ ...formData, baseUrl: e.target.value });
            setValidationResult(null);
          }}
          placeholder={config.defaultBaseUrl}
          hint={config.baseUrlHint}
        />
        <Input
          label="Custom User-Agent"
          value={formData.customUserAgent}
          onChange={(e) => {
            setFormData({ ...formData, customUserAgent: e.target.value });
            setValidationResult(null);
          }}
          placeholder="Mozilla/5.0 ... Chrome/136.0.0.0 Safari/537.36"
          hint="Leave blank to use the default Chrome User-Agent."
        />
        <div className="flex flex-col gap-2 py-1">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-text-main">Custom Headers</p>
              <p className="text-xs text-text-muted">
                Add optional HTTP headers sent to this provider.
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setFormData({
                  ...formData,
                  customHeaders: [...formData.customHeaders, { key: "", value: "" }],
                });
                setValidationResult(null);
              }}
            >
              + Add
            </Button>
          </div>
          {formData.customHeaders.length > 0 && (
            <div className="flex flex-col gap-2 p-3 bg-surface-2 rounded-xl border border-border">
              {formData.customHeaders.map((header, idx) => (
                <div key={idx} className="flex gap-2 items-center">
                  <Input
                    placeholder="Key (e.g. X-Header)"
                    value={header.key}
                    onChange={(e) => {
                      const newHeaders = [...formData.customHeaders];
                      newHeaders[idx] = { ...newHeaders[idx], key: e.target.value };
                      setFormData({ ...formData, customHeaders: newHeaders });
                      setValidationResult(null);
                    }}
                    className="flex-1"
                  />
                  <Input
                    placeholder="Value"
                    value={header.value}
                    onChange={(e) => {
                      const newHeaders = [...formData.customHeaders];
                      newHeaders[idx] = { ...newHeaders[idx], value: e.target.value };
                      setFormData({ ...formData, customHeaders: newHeaders });
                      setValidationResult(null);
                    }}
                    className="flex-1"
                  />
                  <Button
                    variant="ghost"
                    icon="delete"
                    onClick={() => {
                      const newHeaders = formData.customHeaders.filter((_, i) => i !== idx);
                      setFormData({ ...formData, customHeaders: newHeaders });
                      setValidationResult(null);
                    }}
                    className="text-text-muted hover:!text-red-500 p-2 mt-1"
                  />
                </div>
              ))}
            </div>
          )}
        </div>
        <Input
          label="API Key"
          type="password"
          value={checkKey}
          onChange={(e) => {
            setCheckKey(e.target.value);
            setValidationResult(null);
          }}
          hint="Optional. If checked and valid, this key will automatically be saved as API key #1 when you click Create."
        />
        <Input
          label="Model ID (optional)"
          value={checkModelId}
          onChange={(e) => setCheckModelId(e.target.value)}
          placeholder={config.modelIdPlaceholder}
          hint="If provider lacks /models endpoint, enter a model ID to validate via chat/completions instead."
        />
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Button
            onClick={handleValidate}
            disabled={!checkKey || validating || !formData.baseUrl.trim()}
            variant="secondary"
            className="w-full sm:w-auto"
          >
            {validating ? "Checking..." : "Check"}
          </Button>
          {renderValidationResult()}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            onClick={handleSubmit}
            fullWidth
            disabled={
              !formData.name.trim() ||
              !formData.prefix.trim() ||
              !formData.baseUrl.trim() ||
              submitting
            }
          >
            {submitting ? "Creating..." : "Create"}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

AddCompatibleModal.propTypes = {
  variant: PropTypes.oneOf(["openai", "anthropic"]).isRequired,
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onCreated: PropTypes.func.isRequired,
};

export default AddCompatibleModal;
