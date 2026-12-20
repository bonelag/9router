import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { syncToJson } from "@/lib/mitmAliasCache";
import { syncOpenCodeModelLimits } from "@/app/api/cli-tools/opencode-settings/opencodeSync.js";
import {
  extractDashboardAuthToken,
  verifyDashboardAuthToken,
  verifyDashboardPassword,
} from "@/lib/auth/dashboardSession";
import { isLocalhostDashboardRequest } from "@/lib/auth/localRequest";

export const dynamic = "force-dynamic";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const PASSWORD_HEADER = "x-9r-password";

// CLI token requests are already trusted (local machine); skip password re-auth.
function isCliRequest(request) {
  return Boolean(request.headers.get(CLI_TOKEN_HEADER));
}

async function canExportDatabaseWithoutPassword(request) {
  if (isCliRequest(request)) return true;
  if (isLocalhostDashboardRequest(request)) return true;
  const token = extractDashboardAuthToken(request);
  if (token && (await verifyDashboardAuthToken(token))) return true;
  const settings = await getSettings();
  if (settings?.requireLogin === false) return true;
  return false;
}

export async function GET(request) {
  try {
    const canBypassPassword = await canExportDatabaseWithoutPassword(request);
    if (!canBypassPassword && !(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const payload = await exportDb();
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.log("Error exporting database:", error);
    return NextResponse.json({ error: "Failed to export database" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const authPassword =
      (body && typeof body === "object" && !Array.isArray(body) ? body.password : undefined) ??
      request.headers.get(PASSWORD_HEADER);
    if (!isCliRequest(request) && !(await verifyDashboardPassword(authPassword))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Invalid database payload");
    }
    const payload = { ...body };
    delete payload.password;

    await importDb(payload);

    // Ensure runtime caches and synced artifacts take effect immediately after a DB import.
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to re-apply outbound proxy env:", err);
    }
    try {
      resetComboRotation();
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to reset combo rotation:", err);
    }
    try {
      await syncToJson();
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to sync MITM aliases JSON:", err);
    }
    if (!process.env.VITEST) {
      try {
        await syncOpenCodeModelLimits();
      } catch (err) {
        console.warn("[Settings][DatabaseImport] Failed to sync OpenCode model limits:", err);
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error importing database:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to import database" },
      { status: 400 }
    );
  }
}
