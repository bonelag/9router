import { AI_PROVIDERS, isCustomProviderId } from "@/shared/constants/providers";

const STANDARD_CREDENTIAL_FIELDS = [
  "provider",
  "authType",
  "name",
  "displayName",
  "email",
  "apiKey",
  "accessToken",
  "refreshToken",
  "idToken",
  "tokenType",
  "scope",
  "projectId",
  "expiresAt",
  "expiresIn",
  "defaultModel",
];

const TRANSIENT_PROVIDER_SPECIFIC_FIELDS = new Set([
  "proxyPoolId",
  "connectionProxyEnabled",
  "connectionProxyUrl",
  "connectionNoProxy",
  "nodeName",
  "rateLimitedUntil",
  "backoffLevel",
  "consecutiveUseCount",
  "lastTested",
  "lastError",
  "lastErrorAt",
  "testStatus",
]);

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

function sanitizeProviderSpecificData(connection) {
  if (!connection?.providerSpecificData) return undefined;
  // Credentials that live inside providerSpecificData must never reach the client.
  const { sessionToken, opendesignControlKey, dpopJwk, ...providerSpecificData } = connection.providerSpecificData;
  if (!usesAwsCredentialForm(connection.provider) && opendesignControlKey === undefined && dpopJwk === undefined) {
    return undefined;
  }
  return providerSpecificData;
}

export function toProviderConnectionResponse(connection, options = {}) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;
  const includeCustomApiKey = options?.includeCustomApiKey === true && isCustomProviderId(connection?.provider);

  const response = includeCustomApiKey && apiKey !== undefined
    ? { ...safe, apiKey }
    : safe;

  const providerSpecificData = sanitizeProviderSpecificData(connection);
  if (!providerSpecificData) {
    return response;
  }

  return { ...response, providerSpecificData };
}

/**
 * Build a clean canonical credential JSON object for a built-in provider connection,
 * keeping identity/token/key/metadata fields while stripping runtime status & lock noise.
 */
export function buildStandardProviderConnectionJson(connection) {
  if (!connection || typeof connection !== "object") return {};

  const output = {};
  for (const field of STANDARD_CREDENTIAL_FIELDS) {
    const value = connection[field];
    if (value !== undefined && value !== null && value !== "") {
      output[field] = value;
    }
  }

  if (connection.providerSpecificData && typeof connection.providerSpecificData === "object") {
    const cleanPsd = {};
    for (const [key, value] of Object.entries(connection.providerSpecificData)) {
      if (TRANSIENT_PROVIDER_SPECIFIC_FIELDS.has(key)) continue;
      if (value === undefined || value === null || value === "") continue;
      cleanPsd[key] = value;
    }
    if (Object.keys(cleanPsd).length > 0) {
      output.providerSpecificData = cleanPsd;
    }
  }

  return output;
}
