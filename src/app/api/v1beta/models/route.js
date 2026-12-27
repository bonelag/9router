import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * GET /v1beta/models - Gemini compatible models list
 * Mirrors the strict Dashboard-authoritative catalog from buildModelsList(["llm"]).
 */
export async function GET(request) {
  try {
    const keyAccess = request ? await getKeyAccessContext(request) : null;
    const rawModels = await buildModelsList(["llm"]);
    const activeModels = keyAccess ? await filterModelsListForKey(keyAccess, rawModels) : rawModels;
    const models = [];
    const seen = new Set();

    function addModel({ name, displayName, description, methods = ["generateContent"], inputTokenLimit = 128000, outputTokenLimit = 8192 }) {
      if (seen.has(name)) return;
      seen.add(name);
      models.push({
        name,
        displayName,
        description,
        supportedGenerationMethods: methods,
        inputTokenLimit,
        outputTokenLimit,
      });
    }

    for (const model of activeModels) {
      if (!model?.id) continue;
      const inputTokenLimit = Number.isFinite(model.context_length) ? model.context_length : 128000;
      const outputTokenLimit = Number.isFinite(model.max_completion_tokens) ? model.max_completion_tokens : 8192;

      addModel({
        name: `models/${model.id}`,
        displayName: model.name || model.id,
        description: `${model.owned_by || "9router"} model: ${model.id}`,
        inputTokenLimit,
        outputTokenLimit,
      });

      if (model.owned_by === "gemini" && model.id.startsWith("gemini/")) {
        const bareId = model.id.slice(7);
        addModel({
          name: `models/${bareId}`,
          displayName: model.name || bareId,
          description: `Gemini model: ${bareId}`,
          methods: ["generateContent", "streamGenerateContent"],
          inputTokenLimit,
          outputTokenLimit,
        });
      }
    }

    return Response.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json({ error: { message: error.message } }, { status: 500 });
  }
}
