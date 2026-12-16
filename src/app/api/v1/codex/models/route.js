import { getEffectiveCodexModels } from "@/lib/modelRegistry/effectiveResolver.js";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import {
  checkKeyLimits,
  extractClientApiKey,
  filterModelsListForKey,
  getKeyAccessContext,
} from "@/sse/services/keyAccess.js";

/**
 * Codex CLI remote model catalog. This intentionally has Codex's
 * { models: [...] } contract and does not alter the OpenAI /v1/models API.
 */
export async function GET(request) {
  try {
    const apiKey = extractClientApiKey(request);
    if (!apiKey) return Response.json({ error: "API key required" }, { status: 401 });
    const key = await getApiKeyByKey(apiKey);
    if (!key || !key.isActive) return Response.json({ error: "Invalid API key" }, { status: 401 });
    const limitError = await checkKeyLimits(key);
    if (limitError) return limitError;

    const effective = await getEffectiveCodexModels();
    const usable = effective.filter((entry) => entry.source !== "auto" || entry.availability?.status === "available");
    const visible = await filterModelsListForKey(await getKeyAccessContext(request), usable.map((entry) => ({
      id: entry.routedModel,
      object: "model",
      owned_by: "9router-codex",
    })));
    const visibleIds = new Set(visible.map((entry) => entry.id));
    const models = usable.filter((entry) => visibleIds.has(entry.routedModel)).map((entry) => {
      const rawLevels = Array.isArray(entry.thinking_levels)
        ? entry.thinking_levels
        : entry.source === "auto" ? [] : getThinkingLevels("codex", entry.model);
      // Non-reasoning models return null from getThinkingLevels. They still
      // belong in the Codex catalog with an empty effort selector.
      const levels = Array.isArray(rawLevels)
        ? [...new Set(rawLevels.filter((level) => typeof level === "string" && level.trim()))]
        : [];
      const supported = levels.map((effort) => ({ effort, description: `Reasoning effort: ${effort}` }));
      const preferredDefault = levels.includes("medium") ? "medium" : levels[0];
      const contextWindow = entry.caps?.contextWindow;
      return {
        slug: entry.routedModel,
        display_name: entry.name || entry.model,
        description: "Model provided by 9Router.",
        // Codex CLI requires an instruction template even for custom models.
        // The registry does not retain upstream prompts, so use neutral coding guidance.
        base_instructions: "You are a coding assistant. Help the user with their software development tasks, follow their instructions, and use the available tools appropriately.",
        ...(preferredDefault ? { default_reasoning_level: preferredDefault } : {}),
        supported_reasoning_levels: supported,
        shell_type: "unified_exec",
        visibility: "list",
        supported_in_api: true,
        priority: 0,
        support_verbosity: false,
        truncation_policy: { mode: "tokens", limit: 10000 },
        experimental_supported_tools: [],
        input_modalities: entry.caps?.vision === true ? ["text", "image"] : ["text"],
        ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { context_window: contextWindow } : {}),
      };
    });
    return Response.json({ models }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Codex remote model catalog failed:", error);
    return Response.json({ error: "Unable to load Codex model catalog" }, { status: 500 });
  }
}
