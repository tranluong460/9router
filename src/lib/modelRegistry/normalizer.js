/** Normalize duplicated reasoning suffixes without changing upstream variant ids. */
const REASONING_LEVELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const safeString = (value, max = 200) => typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

function normalizeCapabilities(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const caps = {};
  for (const key of ["vision", "reasoning", "tools", "search", "json", "streaming"]) {
    if (typeof value[key] === "boolean") caps[key] = value[key];
  }
  for (const key of ["contextWindow", "maxOutput", "maxCompletionTokens"]) {
    const number = value[key];
    if (Number.isSafeInteger(number) && number > 0 && number <= 10_000_000) caps[key] = number;
  }
  return Object.keys(caps).length ? caps : null;
}

function normalizeReasoningLevels(value) {
  if (!Array.isArray(value)) return null;
  const levels = [...new Set(value.map((item) => typeof item === "string" ? item : item?.effort).filter((item) => typeof item === "string").map((item) => item.toLowerCase()).filter((item) => REASONING_LEVELS.has(item)))];
  return levels.length ? levels : null;
}

export function parseModelIdentity(value, { providerId = null, providerAliases = [] } = {}) {
  const original = typeof value === "string" ? value.trim() : "";
  if (!original) return { original, providerPrefix: null, canonicalId: "", upstreamId: "", reasoning: null, reasoningConflict: false };
  const slash = original.indexOf("/");
  const candidatePrefix = slash > 0 ? original.slice(0, slash) : null;
  const recognized = !providerId || candidatePrefix === providerId || providerAliases.includes(candidatePrefix);
  const explicitPrefix = candidatePrefix && recognized ? candidatePrefix : null;
  const providerPrefix = explicitPrefix || providerId || null;
  const upstreamId = explicitPrefix ? original.slice(slash + 1) : original;
  const suffix = upstreamId.match(/(?:\((?:none|minimal|low|medium|high|xhigh|max)\))+$/i)?.[0] || "";
  const reasoningMatches = [...suffix.matchAll(/\((none|minimal|low|medium|high|xhigh|max)\)/ig)];
  const levels = [...new Set(reasoningMatches.map((match) => match[1].toLowerCase()).filter((level) => REASONING_LEVELS.has(level)))];
  return {
    original, providerPrefix, upstreamId,
    canonicalId: normalizeModelId(upstreamId),
    reasoning: levels.length === 1 ? levels[0] : null,
    reasoningConflict: levels.length > 1,
  };
}

export function normalizeModelId(value) {
  if (typeof value !== "string") return "";
  let id = value.trim();
  // A reasoning level is an adapter suffix, and some providers return an id that
  // already contains it. Remove only identical adjacent suffixes; [1m], version,
  // vendor and other meaningful bracket/colon variants remain untouched.
  const suffix = /\((none|minimal|low|medium|high|xhigh|max)\)$/i;
  while (true) {
    const match = id.match(/\((none|minimal|low|medium|high|xhigh|max)\)\((none|minimal|low|medium|high|xhigh|max)\)$/i);
    if (!match || match[1].toLowerCase() !== match[2].toLowerCase()) break;
    id = id.replace(suffix, "");
  }
  return id;
}

export function normalizeDiscoveredModel(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) return null;
  const rawId = model?.upstreamId || model?.id || model?.slug || model?.model;
  if (typeof rawId !== "string" || !rawId.trim() || rawId.length > 300 || /[\s\u0000-\u001f]/.test(rawId)) return null;
  const identity = parseModelIdentity(rawId, { providerId: "codex", providerAliases: ["cx"] });
  if (identity.reasoningConflict) return null;
  const id = identity.canonicalId;
  if (!id) return null;
  const normalized = { id, upstreamId: identity.upstreamId };
  const name = safeString(model.name || model.display_name || model.displayName, 200);
  const kind = safeString(model.type || model.kind, 40);
  const explicitMapping = safeString(model.upstreamModelId, 300);
  const mappingIdentity = explicitMapping
    ? parseModelIdentity(explicitMapping, { providerId: "codex", providerAliases: ["cx"] })
    : null;
  if (mappingIdentity?.reasoningConflict) return null;
  const upstreamModelId = mappingIdentity
    ? normalizeModelId(mappingIdentity.upstreamId)
    : normalizeModelId(identity.upstreamId);
  const capabilities = normalizeCapabilities({
    ...(model.capabilities && typeof model.capabilities === "object" && !Array.isArray(model.capabilities) ? model.capabilities : {}),
    ...(Array.isArray(model.input_modalities) ? { vision: model.input_modalities.includes("image") } : {}),
  });
  const reasoning = normalizeReasoningLevels(model.thinking_levels)
    || normalizeReasoningLevels(model.supportedReasoningLevels)
    || normalizeReasoningLevels(model.supported_reasoning_levels);
  if (name) normalized.name = name;
  if (kind) normalized.kind = kind;
  if (upstreamModelId) normalized.upstreamModelId = upstreamModelId;
  if (capabilities) normalized.capabilities = capabilities;
  if (reasoning) normalized.thinking_levels = reasoning;
  // Preserve only explicitly supplied, bounded upstream token metadata.
  const contextWindow = model.contextLength ?? model.context_length ?? model.context_window ?? model.contextWindow ?? model.capabilities?.contextWindow;
  if (Number.isSafeInteger(contextWindow) && contextWindow > 0 && contextWindow <= 10_000_000) normalized.contextWindow = contextWindow;
  const maxOutput = model.maxOutputTokens ?? model.max_output_tokens ?? model.maxOutput ?? model.capabilities?.maxOutput ?? model.capabilities?.maxCompletionTokens;
  if (Number.isSafeInteger(maxOutput) && maxOutput > 0 && maxOutput <= 10_000_000) normalized.maxOutput = maxOutput;
  return normalized;
}

export function isAccountAllowedForModel(model, connectionId) {
  // Dynamic discoveries are account scoped. Missing capability data is UNKNOWN,
  // never permission to route. Callers keep legacy built-in/custom policy separate.
  const accountIds = model?.accountIds || model?.availability?.accountIds;
  if (!Array.isArray(accountIds) || !accountIds.includes(connectionId)) return false;
  if (model?.availability?.status && model.availability.status !== "available") return false;
  const status = model.accountAvailability?.[connectionId]?.status;
  return status === "AVAILABLE";
}
