import { getCodexCatalog } from "./codexSync.js";
import { getProviderConnections, getCustomModels, getModelAliases } from "@/lib/localDb.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getProviderAlias } from "@/shared/constants/providers.js";
import { resolveCodexModels as resolveCodexModelsPure } from "./catalog.js";

export function resolveCodexModels(options) {
  return resolveCodexModelsPure({
    ...options,
    outputAlias: getProviderAlias("codex"),
    resolveCapabilities: (modelId) => getCapabilitiesForModel("codex", modelId),
  });
}

/**
 * Canonical Codex model view shared by dashboard, model selector and APIs.
 * Dynamic records are public only while active and granted to an active account.
 * Static/custom records retain their legacy publication policy.
 */
export async function getEffectiveCodexModels() {
  const [catalog, connections, customModels, disabled, aliases] = await Promise.all([
    getCodexCatalog(), getProviderConnections(), getCustomModels(), getDisabledModels(), getModelAliases(),
  ]);
  const { AI_MODELS } = await import("@/shared/constants/config.js");
  const staticModels = AI_MODELS.filter((model) => model.provider === "codex" || model.provider === "cx");
  const intervalMs = Number(catalog.config?.intervalMs) || 6 * 60 * 60 * 1000;
  return resolveCodexModels({
    staticModels, dynamicModels: catalog.models || [], customModels, connections, disabled, aliases,
    grantMaxAgeMs: Math.max(15 * 60 * 1000, intervalMs * 2),
  });
}
