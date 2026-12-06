import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isLocalhostDashboardRequest } from "@/lib/auth/localRequest";
import { buildStandardProviderConnectionJson } from "@/lib/providerConnectionResponse";
import { isCustomProviderId } from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * GET /api/providers/[id]/credentials
 * Localhost-only endpoint returning either the custom provider's stored API key
 * or a built-in provider connection's cleaned standard credential JSON.
 */
export async function GET(request, { params }) {
  try {
    if (!isLocalhostDashboardRequest(request)) {
      return NextResponse.json(
        { error: "Localhost access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json(
        { error: "Connection not found" },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (isCustomProviderId(connection.provider)) {
      return NextResponse.json(
        {
          isLocalhost: true,
          isCustom: true,
          apiKey: connection.apiKey || "",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        isLocalhost: true,
        isCustom: false,
        standardJson: buildStandardProviderConnectionJson(connection),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.log("Error fetching localhost connection credentials:", error);
    return NextResponse.json(
      { error: "Failed to fetch credentials" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
