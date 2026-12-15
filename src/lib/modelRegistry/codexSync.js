import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson, stringifyJson } from "@/lib/db/helpers/jsonCol.js";
import { getProviderConnections, getCustomModels } from "@/lib/localDb.js";
import { AI_MODELS } from "@/shared/constants/models.js";
import { mergeDiscoveredCatalog } from "./catalog.js";
import { normalizeDiscoveredModel } from "./normalizer.js";
import { createRegistryFileLock } from "./lock.js";

const store = makeKv("dynamicModelRegistry");
const KEY = "codex";
const DEFAULTS = { autoSync: true, intervalMs: 6 * 60 * 60 * 1000 };
const REQUEST_TIMEOUT_MS = 45_000;
const RETRIES = 3;
const syncLock = createRegistryFileLock();
let timer = null;
let activeSyncController = null;

export async function getCodexCatalog() {
  return (await store.get(KEY, null)) || {
    config: DEFAULTS, models: [], history: [], revision: 0, generation: 0, lastSync: null, nextSync: null,
    progress: null, error: null,
  };
}

async function persist(update) {
  const db = await getAdapter();
  let next = null;
  db.transaction(() => {
    const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", ["dynamicModelRegistry", KEY]);
    const current = row ? parseJson(row.value, null) : null;
    next = { ...(current || { config: DEFAULTS, models: [], history: [], revision: 0, generation: 0 }), ...update };
    db.run("INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value", ["dynamicModelRegistry", KEY, stringifyJson(next)]);
  });
  return next;
}

async function commitSyncResult(generation, update) {
  const db = await getAdapter();
  let committed = null;
  db.transaction(() => {
    const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", ["dynamicModelRegistry", KEY]);
    const latest = row ? parseJson(row.value, null) : null;
    if (!latest || latest.generation !== generation) return;
    const currentConfig = { ...DEFAULTS, ...latest.config };
    committed = {
      ...latest, ...update, config: latest.config,
      nextSync: currentConfig.autoSync ? new Date(Date.now() + currentConfig.intervalMs).toISOString() : null,
      revision: (Number(latest.revision) || 0) + 1,
    };
    db.run("INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value", ["dynamicModelRegistry", KEY, stringifyJson(committed)]);
  });
  return committed;
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason || new Error("Model sync cancelled"));
  const timerId = setTimeout(done, ms);
  function done() { signal?.removeEventListener("abort", onAbort); resolve(); }
  function onAbort() { clearTimeout(timerId); reject(signal.reason || new Error("Model sync cancelled")); }
  signal?.addEventListener("abort", onAbort, { once: true });
});
async function withTimeout(operation, timeoutMs, parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
  let timeout;
  try {
    return await Promise.race([
      operation(signal),
      new Promise((_, reject) => { timeout = setTimeout(() => { controller.abort(new Error("Model discovery timed out")); reject(new Error("Model discovery timed out")); }, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

async function discover(connection, signal) {
  const { discoverCodexModels } = await import("./codexDiscovery.js");
  let lastError;
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      if (signal?.aborted) throw signal.reason || new Error("Model sync cancelled");
      const result = await withTimeout((requestSignal) => discoverCodexModels(connection, { signal: requestSignal }), REQUEST_TIMEOUT_MS, signal);
      if (result?.status && !result.models?.length) {
        lastError = new Error(result.error || result.warning || `Discovery failed (${result.status})`);
        lastError.status = result.status;
        lastError.retryAfter = result.retryAfter;
        if (result.status !== 429 && result.status < 500) break;
        await wait(Math.min(parseRetryAfter(result.retryAfter) ?? jitteredBackoff(attempt), 30_000), signal);
        continue;
      }
      if (Array.isArray(result?.models)) {
        const models = result.models.map(normalizeDiscoveredModel).filter(Boolean);
        if (models.length > 0) return models;
        throw new Error("Provider returned an empty or invalid model catalog");
      }
      lastError = new Error(result?.error || result?.warning || `Discovery failed (${result?.status || 500})`);
      await wait(jitteredBackoff(attempt), signal);
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw signal.reason || error;
      if (attempt < RETRIES - 1) await wait(jitteredBackoff(attempt), signal);
    }
  }
  throw lastError || new Error("Model discovery failed");
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function jitteredBackoff(attempt) {
  const base = Math.min(1000 * (2 ** attempt), 30_000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

export async function syncCodexModels({ reason = "manual", connectionId = null } = {}) {
  if (!await syncLock.acquire()) return { busy: true, catalog: await getCodexCatalog() };
  activeSyncController = new AbortController();
  const startedAt = new Date().toISOString();
  let old = null;
  try {
    old = await getCodexCatalog();
    const generation = (Number(old.generation) || 0) + 1;
    await persist({ generation, progress: { startedAt, completed: 0, total: 0 }, error: null });
    const activeConnections = (await getProviderConnections()).filter((c) => c.provider === "codex" && c.isActive !== false);
    const connections = connectionId ? activeConnections.filter((connection) => connection.id === connectionId) : activeConnections;
    if (connectionId && !connections.length) throw new Error("Active Codex connection not found");
    if (!connections.length) throw new Error("No active Codex accounts are connected");
    await persist({ progress: { startedAt, completed: 0, total: connections.length } });
    const snapshots = [];
    const errors = [];
    for (const connection of connections) {
      try {
        const models = await discover(connection, activeSyncController.signal);
        snapshots.push({ connectionId: connection.id, models });
      } catch (error) {
        errors.push({ connectionId: connection.id, message: error.message });
      }
      await persist({ progress: { startedAt, completed: snapshots.length + errors.length, total: connections.length } });
    }
    // Empty/failed discovery attempts update capability state to STALE while
    // retaining the last-known-good model records and last successful timestamp.
    const knownModelIds = [
      ...AI_MODELS.filter((model) => model.provider === "codex" || model.provider === "cx").map((model) => model.model),
      ...(await getCustomModels()).filter((model) => model.providerAlias === "codex" || model.providerAlias === "cx").map((model) => model.id),
    ];
    const { models: merged, added, alreadyPresent, updated, deprecated } = mergeDiscoveredCatalog(
      old.models, snapshots, errors, startedAt, { scopeConnectionIds: connections.map((connection) => connection.id), knownModelIds },
    );
    const completedAt = new Date().toISOString();
    const succeeded = snapshots.length > 0;
    const entry = {
      startedAt, completedAt, reason, accounts: snapshots.length, added, alreadyPresent, updated, deprecated, errors,
      ...(!succeeded ? { error: errors.map((error) => error.message).join("; ") || "No account returned models" } : {}),
    };
    const latest = await getCodexCatalog();
    if (latest.generation !== generation) throw new Error("Stale model sync generation; discarding result");
    const config = { ...DEFAULTS, ...latest.config };
    const knownIds = new Set(knownModelIds);
    // Correct legacy history written by versions that counted every first
    // registry insertion as a new user-visible model.
    const history = [entry, ...(latest.history || [])].slice(0, 30).map((record) => {
      const priorAdded = Array.isArray(record.added) ? record.added : [];
      const alreadyPresentIds = priorAdded.filter((id) => knownIds.has(id));
      if (!alreadyPresentIds.length) return record;
      return {
        ...record,
        added: priorAdded.filter((id) => !knownIds.has(id)),
        alreadyPresent: [...new Set([...(record.alreadyPresent || []), ...alreadyPresentIds])],
      };
    });
    const next = await commitSyncResult(generation, {
      models: merged, lastAttemptAt: completedAt, ...(succeeded ? { lastSync: completedAt } : {}),
      progress: null, error: errors.length ? errors.map((e) => e.message).join("; ") : null,
      history,
    });
    if (!next) throw new Error("Stale model sync generation; discarding result");
    return { busy: false, ...(succeeded ? { result: entry } : { error: entry.error }), catalog: next };
  } catch (error) {
    const completedAt = new Date().toISOString();
    const entry = { startedAt, completedAt, reason, error: error.message, added: [], updated: [], deprecated: [] };
    if (old) {
      const config = { ...DEFAULTS, ...old.config };
      await persist({
        progress: null, error: error.message, lastAttemptAt: completedAt,
        nextSync: config.autoSync ? new Date(Date.now() + config.intervalMs).toISOString() : null,
        history: [{ ...entry }, ...(old.history || [])].slice(0, 30),
      });
    }
    return { busy: false, error: error.message, catalog: await getCodexCatalog() };
  } finally {
    activeSyncController = null;
    await syncLock.release();
  }
}

export async function updateCodexSyncConfig(patch) {
  const old = await getCodexCatalog();
  const config = {
    autoSync: typeof patch.autoSync === "boolean" ? patch.autoSync : old.config.autoSync ?? DEFAULTS.autoSync,
    intervalMs: Number.isFinite(Number(patch.intervalMs))
      ? Math.max(15 * 60 * 1000, Math.min(30 * 24 * 60 * 60 * 1000, Number(patch.intervalMs)))
      : old.config.intervalMs ?? DEFAULTS.intervalMs,
  };
  const nextSync = config.autoSync ? new Date(Date.now() + config.intervalMs).toISOString() : null;
  const catalog = await persist({ config, nextSync });
  scheduleCodexModelSync();
  return catalog;
}

export function scheduleCodexModelSync() {
  if (timer) clearTimeout(timer);
  getCodexCatalog().then((catalog) => {
    if (!catalog.config.autoSync) return;
    const interval = Number(catalog.config.intervalMs) || DEFAULTS.intervalMs;
    const plannedAt = Date.parse(catalog.nextSync || "");
    const delay = Number.isFinite(plannedAt)
      ? Math.max(1000, plannedAt - Date.now())
      : catalog.lastSync ? Math.max(1000, Date.parse(catalog.lastSync) + interval - Date.now()) : 1000;
    timer = setTimeout(async () => {
      await syncCodexModels({ reason: catalog.lastSync ? "scheduled" : "startup" });
      scheduleCodexModelSync();
    }, delay);
    timer.unref?.();
  }).catch((error) => console.error("[ModelRegistry] scheduler init failed:", error));
}

export function startCodexModelSync() {
  scheduleCodexModelSync();
}

export function stopCodexModelSync() {
  if (timer) clearTimeout(timer);
  timer = null;
  activeSyncController?.abort(new Error("Application is shutting down"));
}
