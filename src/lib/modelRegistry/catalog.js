import { normalizeDiscoveredModel } from "./normalizer.js";

export function resolveCodexModels({
  staticModels = [], dynamicModels = [], customModels = [], connections = [],
  disabled = {}, aliases = {}, outputAlias = "cx", resolveCapabilities = () => undefined,
  now = Date.now(), grantMaxAgeMs = Infinity,
}) {
  const activeConnections = connections.filter((connection) => connection.provider === "codex" && connection.isActive !== false);
  const activeIds = new Set(activeConnections.map((connection) => connection.id));
  const activeById = new Map(activeConnections.map((connection) => [connection.id, connection]));
  const rows = new Map();
  const isDisabled = (id) => [disabled.codex, disabled.cx].some((ids) => Array.isArray(ids) && ids.includes(id));
  const add = (row) => {
    if (!row?.id || isDisabled(row.id)) return;
    const routedModel = `${outputAlias}/${row.id}`;
    const prior = rows.get(routedModel);
    // A freshly verified account-scoped discovery supersedes a legacy static
    // or manual row with the identical route. Legacy rows remain fallback
    // entries when no current discovery grants the model.
    if (prior && (prior.source === "auto" || row.source !== "auto")) return;
    rows.set(routedModel, {
      provider: "codex", model: row.id, name: row.name || row.id,
      fullModel: routedModel, routedModel,
      alias: aliases[routedModel] || aliases[`codex/${row.id}`] || row.id,
      source: row.source || "built-in",
      caps: row.source === "auto" ? row.caps || undefined : row.caps || resolveCapabilities(row.id),
      ...(row.thinking_levels ? { thinking_levels: row.thinking_levels } : {}),
      ...(row.availability ? { availability: row.availability } : {}),
      ...(row.source === "auto" && row.accountAvailability ? { accountAvailability: row.accountAvailability } : {}),
      ...(row.source === "auto" && Array.isArray(row.upstreamIds) ? { upstreamIds: row.upstreamIds } : {}),
    });
  };
  for (const model of staticModels) add({ ...model, id: model.model || model.id, source: "built-in" });
  for (const model of customModels) {
    if (model.providerAlias === "codex" || model.providerAlias === "cx") {
      add({ ...model, id: model.id, name: model.name || model.id, source: "manual", caps: model.caps });
    }
  }
  for (const model of dynamicModels) {
    if (model.status === "deprecated") continue;
    const grantedActiveIds = (model.accountIds || []).filter((id) => {
      if (!activeIds.has(id)) return false;
      const accountGrant = model.accountAvailability?.[id];
      const availability = accountGrant?.status;
      if (availability !== "AVAILABLE") return false;
      const verifiedAt = Date.parse(accountGrant.lastVerifiedAt || "");
      if (!Number.isFinite(verifiedAt) || now - verifiedAt > grantMaxAgeMs) return false;
      const enabled = activeById.get(id)?.providerSpecificData?.enabledModels;
      return !Array.isArray(enabled) || enabled.length === 0
        || enabled.includes(model.id) || (model.upstreamIds || []).some((upstreamId) => enabled.includes(upstreamId));
    });
    if (!grantedActiveIds.length) continue;
    add({
      ...model, id: model.id, source: "auto",
      availability: { status: "available", accountIds: grantedActiveIds },
      accountAvailability: model.accountAvailability,
      thinking_levels: model.reasoning,
      caps: model.capabilities || model.contextWindow || model.maxOutput
        ? {
            ...model.capabilities,
            ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
            ...(model.maxOutput ? { maxOutput: model.maxOutput } : {}),
          }
        : undefined,
    });
  }
  return [...rows.values()];
}

export function mergeDiscoveredCatalog(previousModels, snapshots, errors = [], syncedAt = new Date().toISOString(), { scopeConnectionIds = null, knownModelIds = [] } = {}) {
  const incomingById = new Map();
  for (const { connectionId, models = [] } of snapshots) {
    for (const raw of models) {
      const model = normalizeDiscoveredModel(raw);
      if (!model) continue;
      const item = incomingById.get(model.id) || {
        id: model.id,
        upstreamIds: [],
        name: model.name || model.display_name || model.id,
        source: "auto",
        provider: "codex",
        kind: model.type || model.kind || null,
        capabilities: model.capabilities || (model.contextWindow || model.maxOutput
          ? { ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}), ...(model.maxOutput ? { maxOutput: model.maxOutput } : {}) }
          : null),
        reasoning: model.thinking_levels || null,
        contextWindow: model.contextWindow || model.capabilities?.contextWindow || null,
        maxOutput: model.maxOutput || model.capabilities?.maxOutput || model.capabilities?.maxCompletionTokens || null,
        variant: model.variant === "review" ? "review" : null,
        upstreamModelId: model.upstreamModelId || model.upstreamId,
        extendedContext: /\[1m\]$/i.test(model.upstreamId),
        accountIds: [],
        accountUpstreamIds: {},
        status: "active",
        firstSeenAt: syncedAt,
      };
      if (!item.upstreamIds.includes(model.upstreamId)) item.upstreamIds.push(model.upstreamId);
      if (!item.accountIds.includes(connectionId)) item.accountIds.push(connectionId);
      item.accountUpstreamIds[connectionId] = model.upstreamModelId || model.upstreamId;
      item.lastSeenAt = syncedAt;
      incomingById.set(model.id, item);
    }
  }
  const previousById = new Map((previousModels || []).map((model) => [model.id, model]));
  const failedIds = new Set(errors.map((error) => error.connectionId));
  const scopeIds = Array.isArray(scopeConnectionIds) ? new Set(scopeConnectionIds) : null;
  const isInScope = (id) => !scopeIds || scopeIds.has(id);
  const incoming = [...incomingById.values()];
  const incomingIds = new Set(incoming.map((model) => model.id));
  const merged = incoming.map((model) => {
    const previous = previousById.get(model.id);
    const accountAvailability = { ...(previous?.accountAvailability || {}) };
    for (const connectionId of model.accountIds || []) {
      accountAvailability[connectionId] = {
        status: "AVAILABLE", lastVerifiedAt: syncedAt,
        ...(model.accountUpstreamIds?.[connectionId] ? { upstreamModelId: model.accountUpstreamIds[connectionId] } : {}),
      };
    }
    for (const connectionId of failedIds) {
      if ((previous?.accountIds || []).includes(connectionId)) {
        accountAvailability[connectionId] = { status: "STALE", lastVerifiedAt: accountAvailability[connectionId]?.lastVerifiedAt || previous?.lastSeenAt || null };
      }
    }
    for (const connectionId of previous?.accountIds || []) {
      if (isInScope(connectionId) && !failedIds.has(connectionId) && !(model.accountIds || []).includes(connectionId)) {
        accountAvailability[connectionId] = { status: "UNAVAILABLE", lastVerifiedAt: syncedAt };
      }
    }
    if (!previous) return { ...model, accountAvailability };
    return {
      ...previous,
      ...model,
      firstSeenAt: previous.firstSeenAt,
      source: "auto",
      accountAvailability,
      accountUpstreamIds: { ...(previous.accountUpstreamIds || {}), ...(model.accountUpstreamIds || {}) },
      accountIds: [...new Set([...(model.accountIds || []), ...(previous.accountIds || []).filter((id) => failedIds.has(id) || !isInScope(id))])],
    };
  });
  for (const previous of previousModels || []) {
    if (incomingIds.has(previous.id)) continue;
    const uncertain = (previous.accountIds || []).some((id) => failedIds.has(id));
    const accountAvailability = { ...(previous.accountAvailability || {}) };
    for (const connectionId of previous.accountIds || []) {
      if (!isInScope(connectionId)) continue;
      accountAvailability[connectionId] = failedIds.has(connectionId)
        ? { status: "STALE", lastVerifiedAt: accountAvailability[connectionId]?.lastVerifiedAt || previous.lastSeenAt || null }
        : { status: "UNAVAILABLE", lastVerifiedAt: syncedAt };
    }
    const hasVerifiedGrant = Object.values(accountAvailability).some((entry) => entry?.status === "AVAILABLE");
    const hasStaleGrant = Object.values(accountAvailability).some((entry) => entry?.status === "STALE");
    merged.push({ ...previous, accountAvailability, status: uncertain || hasVerifiedGrant || hasStaleGrant ? previous.status : "deprecated" });
  }
  const knownIds = new Set(knownModelIds);
  const added = incoming.filter((model) => !previousById.has(model.id) && !knownIds.has(model.id)).map((model) => model.id);
  const alreadyPresent = incoming.filter((model) => !previousById.has(model.id) && knownIds.has(model.id)).map((model) => model.id);
  const metadataFields = ["name", "kind", "capabilities", "reasoning", "contextWindow", "maxOutput", "variant", "upstreamModelId", "extendedContext", "upstreamIds"];
  const updated = incoming.filter((model) => {
    const previous = previousById.get(model.id);
    return previous && metadataFields.some((field) => JSON.stringify(previous[field] ?? null) !== JSON.stringify(model[field] ?? null));
  }).map((model) => model.id);
  const mergedById = new Map(merged.map((model) => [model.id, model]));
  const deprecated = (previousModels || []).filter((model) => mergedById.get(model.id)?.status === "deprecated").map((model) => model.id);
  return { models: merged, added, alreadyPresent, updated, deprecated };
}
