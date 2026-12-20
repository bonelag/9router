import PropTypes from "prop-types";
import { CapacityBadges, Toggle } from "@/shared/components";

export default function ModelRow({
  model,
  fullModel,
  alias,
  copied,
  onCopy,
  testStatus,
  isCustom,
  isFree,
  onDeleteAlias,
  onTest,
  isTesting,
  onDisable,
  isEnabled = true,
  onToggle,
  caps,
  thinkingSuffix,
  onDelete,
  onEdit,
  hasOverride = false,
  translateActive = false,
}) {
  const displayModel = thinkingSuffix ? `${fullModel}(${thinkingSuffix})` : fullModel;
  const borderColor = testStatus === "ok"
    ? "border-green-500/40"
    : testStatus === "error"
    ? "border-red-500/40"
    : "border-border";

  const iconColor = testStatus === "ok"
    ? "#22c55e"
    : testStatus === "error"
    ? "#ef4444"
    : undefined;

  return (
    <div className={`group w-full sm:w-auto min-w-0 max-w-full rounded-lg border px-3 py-2 ${borderColor} hover:bg-sidebar/50 transition-opacity ${!isEnabled ? "opacity-60" : ""}`}>
      <div className="flex min-w-0 items-start gap-2 sm:items-center">
        <span
          className="material-symbols-outlined shrink-0 text-base mt-0.5 sm:mt-0"
          style={iconColor ? { color: iconColor } : undefined}
        >
          {testStatus === "ok" ? "check_circle" : testStatus === "error" ? "cancel" : "smart_toy"}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <code className="w-fit max-w-full break-all rounded bg-sidebar px-1.5 py-0.5 font-mono text-xs text-text-muted sm:max-w-[360px] sm:truncate">{displayModel}</code>
          <span className="flex min-w-0 items-center text-[9px] gap-1 pl-1">
            {model.name && <span className="break-all sm:truncate text-[9px] italic text-text-muted/70">{model.name}</span>}
            {translateActive && (
              <span
                className="inline-flex items-center gap-0.5 rounded bg-indigo-500/10 px-1 py-0.25 text-[9px] font-medium text-indigo-600 dark:text-indigo-400"
                title="Translating non-English user messages to English"
              >
                <span className="material-symbols-outlined text-[10px]">translate</span>
                EN
              </span>
            )}
            <CapacityBadges caps={caps} colorOverride="text-text-muted/70" size={12} />
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {onTest && (
            <div className="relative shrink-0 group/btn">
              <button
                type="button"
                aria-label={`Test ${displayModel}`}
                onClick={onTest}
                disabled={isTesting}
                className={`rounded p-0.5 text-text-muted transition-opacity hover:bg-sidebar hover:text-primary ${isTesting ? "opacity-100" : "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"}`}
              >
                <span className="material-symbols-outlined text-base" style={isTesting ? { animation: "spin 1s linear infinite" } : undefined}>
                  {isTesting ? "progress_activity" : "science"}
                </span>
              </button>
              <span className="pointer-events-none absolute mt-1 top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
                {isTesting ? "Testing..." : "Test"}
              </span>
            </div>
          )}
          <div className="relative shrink-0 group/btn">
            <button
              type="button"
              aria-label={`Copy ${displayModel}`}
              onClick={() => onCopy(displayModel, `model-${model.id}`)}
              className="rounded p-0.5 text-text-muted hover:bg-sidebar hover:text-primary"
            >
              <span className="material-symbols-outlined text-base">
                {copied === `model-${model.id}` ? "check" : "content_copy"}
              </span>
            </button>
            <span className="pointer-events-none absolute mt-1 top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
              {copied === `model-${model.id}` ? "Copied!" : "Copy"}
            </span>
          </div>
          {onEdit && (
            <div className="relative shrink-0 group/btn">
              <button
                onClick={onEdit}
                className={`rounded p-0.5 transition-opacity hover:bg-sidebar hover:text-primary ${hasOverride ? "text-primary opacity-100" : "text-text-muted opacity-100 sm:opacity-0 sm:group-hover:opacity-100"}`}
                title="Edit model settings"
              >
                <span className="material-symbols-outlined text-sm">edit</span>
              </button>
              <span className="pointer-events-none absolute mt-1 top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
                Edit settings
              </span>
            </div>
          )}
          {onToggle && (
            <Toggle
              size="sm"
              checked={isEnabled}
              onChange={onToggle}
              className="shrink-0"
            />
          )}
          {onDelete ? (
            <button
              onClick={onDelete}
              className="p-1 hover:bg-red-50 dark:hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
              title="Delete model"
            >
              <span className="material-symbols-outlined text-sm">delete</span>
            </button>
          ) : isCustom ? (
            <button
              type="button"
              aria-label={`Remove ${displayModel}`}
              onClick={onDeleteAlias}
              className="rounded p-0.5 text-text-muted opacity-100 transition-opacity hover:bg-red-500/10 hover:text-red-500 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
              title="Remove custom model"
            >
              <span className="material-symbols-outlined text-base">close</span>
            </button>
          ) : !onToggle && onDisable ? (
            <button
              type="button"
              aria-label={`Disable ${displayModel}`}
              onClick={onDisable}
              className="rounded p-0.5 text-text-muted opacity-100 transition-opacity hover:bg-red-500/10 hover:text-red-500 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
              title="Disable this model"
            >
              <span className="material-symbols-outlined text-base">close</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

ModelRow.propTypes = {
  model: PropTypes.shape({
    id: PropTypes.string.isRequired,
  }).isRequired,
  fullModel: PropTypes.string.isRequired,
  alias: PropTypes.string,
  copied: PropTypes.string,
  onCopy: PropTypes.func.isRequired,
  testStatus: PropTypes.oneOf(["ok", "error"]),
  isCustom: PropTypes.bool,
  isFree: PropTypes.bool,
  onDeleteAlias: PropTypes.func,
  onTest: PropTypes.func,
  isTesting: PropTypes.bool,
  onDisable: PropTypes.func,
  isEnabled: PropTypes.bool,
  onToggle: PropTypes.func,
  caps: PropTypes.object,
  thinkingSuffix: PropTypes.string,
  onDelete: PropTypes.func,
  onEdit: PropTypes.func,
  hasOverride: PropTypes.bool,
  translateActive: PropTypes.bool,
};
