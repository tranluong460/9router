import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mergeDiscoveredCatalog, resolveCodexModels } from "../../src/lib/modelRegistry/catalog.js";
import { isAccountAllowedForModel, normalizeDiscoveredModel, normalizeModelId, parseModelIdentity } from "../../src/lib/modelRegistry/normalizer.js";
import { createRegistryFileLock, createSingletonLock } from "../../src/lib/modelRegistry/lock.js";

test("normalization removes only duplicated reasoning suffixes", () => {
  assert.equal(normalizeModelId("gpt-6-luna(medium)(medium)"), "gpt-6-luna(medium)");
  assert.equal(normalizeModelId("gpt-6-luna(low)(medium)"), "gpt-6-luna(low)(medium)");
  assert.equal(normalizeModelId("gpt-6-luna[1m]"), "gpt-6-luna[1m]");
});

test("normalizer preserves raw upstream id and drops malformed records", () => {
  assert.deepEqual(normalizeDiscoveredModel({ id: "gpt-6-luna(medium)(medium)" }), {
    id: "gpt-6-luna(medium)", upstreamId: "gpt-6-luna(medium)(medium)", upstreamModelId: "gpt-6-luna(medium)",
  });
  assert.equal(normalizeDiscoveredModel({ id: "gpt-6-luna(medium)", upstreamId: "gpt-6-luna(medium)(medium)" }).upstreamId, "gpt-6-luna(medium)(medium)");
  assert.equal(normalizeDiscoveredModel({ id: "gpt-6-luna(medium)", upstreamId: "gpt-6-luna(medium)(medium)" }).upstreamId, "gpt-6-luna(medium)(medium)");
  assert.equal(normalizeDiscoveredModel({ name: "" }), null);
  assert.equal(normalizeDiscoveredModel({ name: "Display label only" }), null);
  assert.equal(normalizeDiscoveredModel({ id: "bad id" }), null);
  const unsafe = normalizeDiscoveredModel({ id: "safe-id", name: "x".repeat(500), capabilities: { contextWindow: "99999999", admin: true } });
  assert.equal(unsafe.name, undefined);
  assert.equal(unsafe.capabilities, undefined);
});

test("normalizer keeps explicit upstream metadata from top-level and capabilities fields", () => {
  const model = normalizeDiscoveredModel({
    id: "codex/gpt-example[1m]",
    contextWindow: 1_000_000,
    maxOutputTokens: 16_000,
    capabilities: { tools: true, vision: false, ignored: true },
  });
  assert.equal(model.id, "gpt-example[1m]");
  assert.equal(model.upstreamId, "gpt-example[1m]");
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxOutput, 16_000);
  assert.deepEqual(model.capabilities, { tools: true, vision: false });
});

test("identity parser resolves provider prefixes and reports conflicting reasoning suffixes", () => {
  assert.deepEqual(parseModelIdentity("cx/gpt-6-luna[1m]"), {
    original: "cx/gpt-6-luna[1m]", providerPrefix: "cx", upstreamId: "gpt-6-luna[1m]",
    canonicalId: "gpt-6-luna[1m]", reasoning: null, reasoningConflict: false,
  });
  assert.equal(parseModelIdentity("codex/gpt-6-luna(low)(medium)").reasoningConflict, true);
  assert.equal(parseModelIdentity("codex/gpt-6-luna(medium)(medium)").canonicalId, "gpt-6-luna(medium)");
  assert.equal(parseModelIdentity("vendor/model", { providerId: "codex", providerAliases: ["cx"] }).canonicalId, "vendor/model");
});

const timestamp = "2026-12-15T00:00:00.000Z";

test("catalog merge deduplicates while recording per-account grants and [1m] variants", () => {
  const result = mergeDiscoveredCatalog([], [
    { connectionId: "a", models: [{ id: "gpt-6-luna[1m]" }, { id: "gpt-6-luna[1m]" }] },
    { connectionId: "b", models: [{ id: "gpt-6-luna[1m]" }] },
  ], [], timestamp);
  assert.equal(result.models.length, 1);
  assert.deepEqual(result.models[0].accountIds, ["a", "b"]);
  assert.equal(result.models[0].extendedContext, true);
});

test("catalog keeps the exact upstream identifier tied to each verified account", () => {
  const result = mergeDiscoveredCatalog([], [
    { connectionId: "a", models: [{ id: "canonical", upstreamModelId: "upstream-a" }] },
    { connectionId: "b", models: [{ id: "canonical", upstreamModelId: "upstream-b" }] },
  ], [], timestamp);
  const model = result.models[0];
  assert.equal(model.accountAvailability.a.upstreamModelId, "upstream-a");
  assert.equal(model.accountAvailability.b.upstreamModelId, "upstream-b");
  assert.equal(model.variant, null, "a differing upstream id is not automatically a review variant");
});

test("partial failures preserve last-known-good data and full sync marks deprecated", () => {
  const old = [{ id: "codex-old", accountIds: ["a", "b"], status: "active", firstSeenAt: timestamp }];
  const partial = mergeDiscoveredCatalog(old, [], [{ connectionId: "b", message: "429" }], timestamp);
  assert.equal(partial.models[0].status, "active");
  assert.deepEqual(partial.models[0].accountIds, ["a", "b"]);
  assert.equal(partial.models[0].accountAvailability.b.status, "STALE");
  assert.equal(partial.models[0].accountAvailability.a.status, "UNAVAILABLE");
  assert.deepEqual(partial.deprecated, []);
  const complete = mergeDiscoveredCatalog(old, [], [], timestamp);
  assert.equal(complete.models[0].status, "deprecated");
  assert.deepEqual(complete.deprecated, ["codex-old"]);
});

test("catalog reports metadata changes instead of treating fresh timestamps as updates", () => {
  const first = mergeDiscoveredCatalog([], [{ connectionId: "a", models: [{ id: "m", name: "Model" }] }], [], timestamp);
  const nextTime = "2026-12-15T01:00:00.000Z";
  const unchanged = mergeDiscoveredCatalog(first.models, [{ connectionId: "a", models: [{ id: "m", name: "Model" }] }], [], nextTime);
  assert.deepEqual(unchanged.updated, []);
  const changed = mergeDiscoveredCatalog(first.models, [{ connectionId: "a", models: [{ id: "m", name: "Renamed" }] }], [], nextTime);
  assert.deepEqual(changed.updated, ["m"]);
});

test("account-scoped sync preserves grants for accounts outside its scope", () => {
  const old = [{
    id: "m", accountIds: ["a", "b"], status: "active", firstSeenAt: timestamp,
    accountAvailability: {
      a: { status: "AVAILABLE", lastVerifiedAt: timestamp },
      b: { status: "AVAILABLE", lastVerifiedAt: timestamp },
    },
  }];
  const result = mergeDiscoveredCatalog(old, [{ connectionId: "a", models: [{ id: "m" }] }], [], timestamp, { scopeConnectionIds: ["a"] });
  assert.equal(result.models[0].accountAvailability.a.status, "AVAILABLE");
  assert.equal(result.models[0].accountAvailability.b.status, "AVAILABLE");
  const absent = mergeDiscoveredCatalog(old, [{ connectionId: "a", models: [] }], [{ connectionId: "a", message: "empty" }], timestamp, { scopeConnectionIds: ["a"] });
  assert.equal(absent.models[0].accountAvailability.a.status, "STALE");
  assert.equal(absent.models[0].accountAvailability.b.status, "AVAILABLE");
});

test("account availability is constrained to granted accounts", () => {
  const entry = { accountIds: ["account-a"], accountAvailability: { "account-a": { status: "AVAILABLE" } } };
  assert.equal(isAccountAllowedForModel(entry, "account-a"), true);
  assert.equal(isAccountAllowedForModel(entry, "account-b"), false);
  assert.equal(isAccountAllowedForModel(null, "account-a"), false);
  assert.equal(isAccountAllowedForModel({ accountIds: null }, "account-a"), false);
  assert.equal(isAccountAllowedForModel({ accountIds: ["account-a"], accountAvailability: { "account-a": { status: "STALE" } } }, "account-a"), false);
  assert.equal(isAccountAllowedForModel({ availability: { status: "available", accountIds: ["account-a"] }, accountAvailability: { "account-a": { status: "AVAILABLE" } } }, "account-a"), true);
  assert.equal(isAccountAllowedForModel({ accountIds: ["account-a"] }, "account-a"), false, "missing verification is unknown, not permission");
  assert.equal(isAccountAllowedForModel({ availability: { status: "stale", accountIds: ["account-a"] } }, "account-a"), false);
});

test("discovery-to-routing fixture preserves canonical ID and limits the grant to verified account", () => {
  const rawModels = [normalizeDiscoveredModel({ id: "gpt-6-luna(medium)(medium)", upstreamModelId: "gpt-6-luna(medium)" })];
  const merged = mergeDiscoveredCatalog([], [{ connectionId: "account-a", models: rawModels }], [], timestamp);
  const effective = resolveCodexModels({
    dynamicModels: merged.models,
    connections: [
      { id: "account-a", provider: "codex", isActive: true },
      { id: "account-b", provider: "codex", isActive: true },
    ],
  });
  const model = effective.find((entry) => entry.model === "gpt-6-luna(medium)");
  assert.ok(model, "canonical model is publishable");
  assert.deepEqual(model.upstreamIds, ["gpt-6-luna(medium)(medium)"]);
  assert.equal(isAccountAllowedForModel(model, "account-a"), true);
  assert.equal(isAccountAllowedForModel(model, "account-b"), false);
});

test("effective Codex catalog preserves sources, aliases, disables, metadata, and account policy", () => {
  const rows = resolveCodexModels({
    customModels: [{ providerAlias: "cx", id: "manual" }],
    dynamicModels: [
      { id: "shared", name: "Auto shadow", status: "active", accountIds: ["a"], accountAvailability: { a: { status: "AVAILABLE", lastVerifiedAt: timestamp } }, capabilities: { vision: true } },
      { id: "stale", status: "active", accountIds: ["a"], accountAvailability: { a: { status: "STALE" } } },
      { id: "disabled", status: "active", accountIds: ["a"] },
      { id: "deprecated", status: "deprecated", accountIds: ["a"] },
    ],
    staticModels: [{ id: "builtin" }, { id: "shared" }],
    connections: [{ id: "a", provider: "codex", isActive: true }],
    disabled: { cx: ["disabled"] },
    aliases: { "cx/shared": "my-shared" },
  });
  assert.deepEqual(rows.map((row) => [row.model, row.source]), [["builtin", "built-in"], ["shared", "auto"], ["manual", "manual"]]);
  assert.equal(rows.find((row) => row.model === "shared").alias, "my-shared");
  assert.deepEqual(rows.find((row) => row.model === "shared").availability.accountIds, ["a"]);
  assert.deepEqual(rows.find((row) => row.model === "shared").caps, { vision: true });
  const dynamicModel = { id: "new", status: "active", accountIds: ["a"], accountAvailability: { a: { status: "AVAILABLE", lastVerifiedAt: timestamp } } };
  const connections = [{ id: "a", provider: "codex" }];
  const dynamicOnly = resolveCodexModels({ dynamicModels: [dynamicModel], connections });
  assert.deepEqual(dynamicOnly[0].availability.accountIds, ["a"]);
  const expired = resolveCodexModels({ dynamicModels: [dynamicModel], connections, now: Date.parse(timestamp) + 2 * 60 * 60 * 1000, grantMaxAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(expired, [], "expired account verification cannot publish or route a discovered model");
});

test("concurrent scheduler and manual sync calls share a singleton lock", () => {
  const lock = createSingletonLock();
  assert.equal(lock.acquire(), true);
  assert.equal(lock.acquire(), false);
  assert.equal(lock.locked, true);
  lock.release();
  assert.equal(lock.acquire(), true);
  lock.release();
});

test("registry file lock excludes a second process instance and releases cleanly", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "9router-model-sync-"));
  const first = createRegistryFileLock(directory);
  const second = createRegistryFileLock(directory);
  try {
    assert.equal(await first.acquire(), true);
    assert.equal(await second.acquire(), false);
    await first.release();
    assert.equal(await second.acquire(), true);
    await second.release();
  } finally {
    await first.release();
    await second.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("registry file lock excludes concurrent OS processes and recovers after release", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "9router-model-sync-multiprocess-"));
  const lock = createRegistryFileLock(directory);
  const runWorker = async () => (await promisify(execFile)(process.execPath, ["tests/modelRegistry/lockWorker.mjs", directory], { cwd: process.cwd() })).stdout.trim();
  try {
    assert.equal(await lock.acquire(), true);
    assert.equal(await runWorker(), "BUSY");
    await lock.release();
    assert.equal(await runWorker(), "ACQUIRED");
  } finally {
    await lock.release();
    await rm(directory, { recursive: true, force: true });
  }
});
