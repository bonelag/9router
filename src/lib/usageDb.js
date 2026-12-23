// Shim → re-export from new SQLite-based DB layer (src/lib/db/)
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRecentLogs, clearAllUsageStats,
  saveRequestDetail, getRequestDetails, getRequestDetailById, flushRequestDetails,
} from "@/lib/db/index.js";
