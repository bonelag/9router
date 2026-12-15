"use client";

import { Suspense, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { RequestLogger, SegmentedControl, Button, ConfirmModal } from "@/shared/components";
import UsageStats, { UsagePageSkeleton, UsageStatsSkeleton } from "@/shared/components/UsageStats";
import { invalidateCache } from "@/shared/utils/clientCache";
import { useNotificationStore } from "@/store/notificationStore";
import RequestDetailsTab from "./components/RequestDetailsTab";

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsagePage() {
  return (
    <Suspense fallback={<UsagePageSkeleton />}>
      <UsageContent />
    </Suspense>
  );
}

function UsageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const notify = useNotificationStore();

  const [period, setPeriod] = useState("today");
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [resetToken, setResetToken] = useState(0);

  const tabFromUrl = searchParams.get("tab");
  const activeTab = tabFromUrl && ["overview", "logs", "details"].includes(tabFromUrl)
    ? tabFromUrl
    : "overview";

  const handleTabChange = (value) => {
    if (value === activeTab) return;
    const params = new URLSearchParams(searchParams);
    params.set("tab", value);
    router.push(`/dashboard/usage?${params.toString()}`, { scroll: false });
  };

  const handleClearAllStats = async () => {
    setClearing(true);
    try {
      const res = await fetch("/api/usage/stats", { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to clear usage statistics");
      }
      invalidateCache("/api/usage");
      setResetToken((n) => n + 1);
      setClearModalOpen(false);
      notify.success("All usage statistics cleared");
    } catch (error) {
      notify.error(error.message || "Failed to clear usage statistics");
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      {/* Tabs + period selector + clear button on same row */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl
          options={[
            { value: "overview", label: "Overview" },
            { value: "details", label: "Details" },
          ]}
          value={activeTab}
          onChange={handleTabChange}
          className="w-full sm:w-auto"
        />
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {activeTab === "overview" && (
            <SegmentedControl
              options={PERIODS}
              value={period}
              onChange={setPeriod}
              size="sm"
              className="w-full sm:w-auto"
            />
          )}
          <Button
            variant="outline"
            size="sm"
            icon="delete_sweep"
            onClick={() => setClearModalOpen(true)}
            className="text-red-500 border-red-500/30 hover:bg-red-500/10 hover:border-red-500/50 shrink-0"
          >
            Clear All Stats
          </Button>
        </div>
      </div>

      {activeTab === "overview" && (
        <Suspense fallback={<UsageStatsSkeleton />}>
          <UsageStats period={period} setPeriod={setPeriod} hidePeriodSelector resetToken={resetToken} />
        </Suspense>
      )}
      {activeTab === "logs" && <RequestLogger />}
      {activeTab === "details" && <RequestDetailsTab resetToken={resetToken} />}

      <ConfirmModal
        isOpen={clearModalOpen}
        onClose={() => !clearing && setClearModalOpen(false)}
        onConfirm={handleClearAllStats}
        title="Clear All Stats"
        message="This will permanently delete all usage history, daily summaries, and request details. This action cannot be undone."
        confirmText="Clear All"
        variant="danger"
        loading={clearing}
      />
    </div>
  );
}
