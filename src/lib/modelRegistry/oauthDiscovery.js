import { updateProviderCredentials } from "@/sse/services/tokenRefresh";

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || new Error("Model discovery cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new Error("Model discovery cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function readBoundedJson(response, limitBytes = 4 * 1024 * 1024) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Provider model catalog exceeded the 4 MiB limit");
  }
  if (!response.body) return response.json();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limitBytes) {
        await reader.cancel();
        throw new Error("Provider model catalog exceeded the 4 MiB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(body));
}

// Shared provider discovery flow: bounded payload, token refresh on 401/403,
// credential persistence, cancellation and provider-specific parsing.
export const buildOAuthModelResolver = ({ refreshFn, fetchFn, parseFn, errorLabel }) => async (connection, { signal } = {}) => {
  const { accessToken, refreshToken } = connection;
  if (!accessToken) return { error: "No valid token found", status: 401 };
  let warning;
  let status;
  let retryAfter;
  try {
    let response = await fetchFn(accessToken, connection, signal);
    if (!response.ok && (response.status === 401 || response.status === 403) && refreshToken) {
      const refreshed = await awaitWithSignal(refreshFn(connection, signal), signal);
      if (refreshed?.accessToken) {
        if (signal?.aborted) throw signal.reason || new Error("Model discovery cancelled");
        await updateProviderCredentials(connection.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || refreshToken,
          expiresIn: refreshed.expiresIn,
        });
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
        response = await fetchFn(refreshed.accessToken, connection, signal);
      }
    }
    if (response.ok) {
      const data = await readBoundedJson(response);
      const models = parseFn(data);
      if (!Array.isArray(models) || models.length > 5000) throw new Error("Provider model catalog has an invalid model count");
      if (models.length > 0) return { models };
    } else {
      const errorText = await response.text();
      warning = `${errorLabel}: ${response.status} ${errorText}`;
      status = response.status;
      retryAfter = response.headers.get("retry-after") || undefined;
      console.log(`${errorLabel} (falling back to static):`, errorText);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    warning = `${errorLabel}: ${error.message}`;
    console.log(`${errorLabel} (falling back to static):`, error.message);
  }
  return { models: [], warning, status, retryAfter };
};
