import { refreshCodexToken } from "@/sse/services/tokenRefresh";
import codexProvider from "open-sse/providers/registry/codex.js";
import { buildOAuthModelResolver } from "./oauthDiscovery.js";

const MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

function parseCodexModels(data) {
  const models = Array.isArray(data) ? data : data?.data || data?.models || data?.results || [];
  return models.flatMap((model) => {
    const id = model?.id || model?.slug || model?.model || model?.name;
    if (!id) return [];
    const name = model?.display_name || model?.displayName || model?.name || id;
    const normalized = { ...model, id, name };
    const isChatModel = (model?.type || "llm") !== "image" && !id.toLowerCase().includes("embed");
    if (!isChatModel || id.endsWith("-review")) return [normalized];
    return [normalized, { ...normalized, id: `${id}-review`, name: `${name} Review`, upstreamModelId: id, quotaFamily: "review" }];
  });
}

const resolveCodexModels = buildOAuthModelResolver({
  refreshFn: (connection) => refreshCodexToken(connection.refreshToken),
  fetchFn: (token, _connection, signal) => fetch(MODELS_URL, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "Authorization": `Bearer ${token}`,
      "originator": "codex_cli_rs",
    },
    signal,
  }),
  parseFn: parseCodexModels,
  errorLabel: "Failed to fetch Codex models",
});

export function discoverCodexModels(connection, options) {
  return resolveCodexModels(connection, options);
}
