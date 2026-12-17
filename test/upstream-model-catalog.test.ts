import assert from "node:assert/strict";
import type http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BUILTIN_UPSTREAM_MODELS,
  UPSTREAM_MODEL_CACHE_FILE,
  builtinUpstreamModelSnapshot,
  currentUpstreamModelSnapshot,
  normalizeUpstreamModelSlots,
  mergeObservationsIntoPayload,
  observeTierModels,
  readUpstreamModelCache,
  refreshUpstreamModelCatalog,
  toUpstreamModelPayload,
  writeUpstreamModelCache,
} from "../src/services/upstream-model-catalog.js";
import { ModelAccessController } from "../src/services/model-access.js";
import { _resetModelMappingStoresForTest, installModelMappingStore, ModelMappingStore } from "../src/services/model-mapping-store.js";
import { tryHandleAdminSettingsRoutes } from "../src/web/admin/settings-routes.js";
import { tryHandleAdminUpstreamModelRoutes } from "../src/web/admin/upstream-models-routes.js";
import type { WebAdminContext } from "../src/web/admin/route-helpers.js";

const FORBIDDEN_LEAKS = ["wsHost", "ws_host", "region", "outpostId", "slotId", "outpost_id"];

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function poolOf(...rawKeys: string[]): { allManagedKeys(): Array<{ rawKey: string; enabled: boolean }> } {
  return { allManagedKeys: () => rawKeys.map((rawKey) => ({ rawKey, enabled: true })) };
}

function fakeResponse() {
  const captured: { status?: number; payload?: unknown } = {};
  const res = {
    writeHead: () => res,
    end: () => res,
  } as unknown as http.ServerResponse;
  return { res, captured };
}

function fakeContext(input: {
  dataDir?: string;
  rawKeys?: string[];
  captured: { status?: number; payload?: unknown };
}): WebAdminContext {
  return {
    config: { dataDir: input.dataDir, maxBodyBytes: 1024 } as WebAdminContext["config"],
    keyPool: poolOf(...(input.rawKeys ?? [])) as unknown as WebAdminContext["keyPool"],
    sendJson: (_res: http.ServerResponse, status: number, payload: unknown) => {
      input.captured.status = status;
      input.captured.payload = payload;
    },
  } as unknown as WebAdminContext;
}

describe("builtin upstream model catalog", () => {
  it("lists every Quick tier with de-branded labels and context windows, including advanced and thinking variants", () => {
    const ids = BUILTIN_UPSTREAM_MODELS.map((m) => m.id);
    assert.deepEqual(ids, ["quick-fast", "quick-balanced", "quick-balanced-think", "quick-smart", "quick-smart-think", "quick-opus55", "quick-opus55-think", "quick-advanced"]);
    for (const model of BUILTIN_UPSTREAM_MODELS) {
      assert.match(model.id, /^quick-[a-z0-9-]+$/);
      assert.ok(model.label.length > 0);
      assert.ok(!/via\s+Quick/i.test(model.label), `label should be de-branded: ${model.label}`);
      assert.equal(model.contextWindow, 1_000_000);
    }
    const haiku = BUILTIN_UPSTREAM_MODELS.find((m) => m.id === "quick-fast");
    assert.equal(haiku?.upstreamModel, "us.anthropic.claude-haiku-5-5");
    assert.equal(haiku?.priced, true);
  });

  it("serves a builtin snapshot with a parseable timestamp and no upstream host details", () => {
    const snapshot = builtinUpstreamModelSnapshot();
    assert.equal(snapshot.source, "builtin");
    assert.ok(Number.isFinite(Date.parse(snapshot.fetchedAt)));
    assert.equal(snapshot.models.length, BUILTIN_UPSTREAM_MODELS.length);

    const serialized = JSON.stringify(toUpstreamModelPayload(snapshot));
    for (const token of FORBIDDEN_LEAKS) assert.ok(!serialized.includes(token), `leaked ${token}`);
    const payload = toUpstreamModelPayload(snapshot) as unknown as { models: Array<Record<string, unknown>> };
    for (const model of payload.models) {
      assert.deepEqual(
        Object.keys(model).filter((key) => !["id", "label", "contextWindow", "upstreamModel", "priced"].includes(key)),
        [],
      );
    }
  });

  it("drops upstream slots outside the routable mode whitelist and de-duplicates them", () => {
    const models = normalizeUpstreamModelSlots([
      { mode: "fast", label: "  Upstream\tFast  " },
      { mode: "fast", label: "duplicate" },
      { mode: "advanced", label: "Advanced" },
      { mode: "ws://evil.example", label: "spoofed" },
      { mode: "smart" },
    ]);
    assert.deepEqual(models.map((m) => m.id), ["quick-fast", "quick-smart"]);
    assert.equal(models[0]?.label, "Upstream Fast");
    assert.equal(models[1]?.label, BUILTIN_UPSTREAM_MODELS.find((m) => m.id === "quick-smart")?.label);
  });
});

describe("upstream model cache", () => {
  it("keeps measured thinking variants when a refresh supplies only base modes", () => {
    const payload = toUpstreamModelPayload(builtinUpstreamModelSnapshot());
    payload.models = payload.models.filter(m => m.id === "quick-smart");
    const report = mergeObservationsIntoPayload(payload, {
      "quick-smart-think": { upstreamModel: "observed-sonnet", requests: 3, lastSeenAt: "2026-12-17T09:00:00Z" },
    });
    assert.deepEqual(report.models.map(m => [m.id, m.observedSource]), [
      ["quick-smart", "catalog"], ["quick-smart-think", "measured"],
    ]);
    assert.equal(report.models[1]?.upstreamModel, "observed-sonnet");
    assert.equal(payload.models.length, 1);
  });

  it("round-trips a fetched snapshot and ignores missing, corrupt or builtin caches", () => {
    const dir = tempDir("q2a-upstream-models-");
    try {
      assert.equal(readUpstreamModelCache(dir), null);
      assert.equal(readUpstreamModelCache(undefined), null);

      const builtin = builtinUpstreamModelSnapshot();
      assert.equal(writeUpstreamModelCache(dir, builtin), false);
      assert.equal(readUpstreamModelCache(dir), null);

      const fetched = {
        models: [{ id: "quick-smart", label: "Claude Opus 5.5", contextWindow: 1_000_000 }],
        source: "fetched" as const,
        fetchedAt: "2026-12-16T10:00:00.000Z",
      };
      assert.equal(writeUpstreamModelCache(dir, fetched), true);
      const stored = JSON.parse(readFileSync(path.join(dir, UPSTREAM_MODEL_CACHE_FILE), "utf8")) as Record<string, unknown>;
      assert.equal(stored.version, 1);
      assert.deepEqual(readUpstreamModelCache(dir), fetched);

      writeFileSync(path.join(dir, UPSTREAM_MODEL_CACHE_FILE), "{not json");
      assert.equal(readUpstreamModelCache(dir), null);

      writeFileSync(
        path.join(dir, UPSTREAM_MODEL_CACHE_FILE),
        JSON.stringify({ source: "builtin", fetchedAt: "2026-12-16T10:00:00.000Z", models: [{ id: "quick-fast" }] }),
      );
      assert.equal(readUpstreamModelCache(dir), null);

      writeFileSync(
        path.join(dir, UPSTREAM_MODEL_CACHE_FILE),
        JSON.stringify({ source: "fetched", fetchedAt: "not-a-date", models: [{ id: "quick-fast", label: "x" }] }),
      );
      assert.equal(readUpstreamModelCache(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects cache entries with ids outside the quick-* space and truncates long labels", () => {
    const dir = tempDir("q2a-upstream-models-guard-");
    try {
      writeFileSync(
        path.join(dir, UPSTREAM_MODEL_CACHE_FILE),
        JSON.stringify({
          source: "fetched",
          fetchedAt: "2026-12-16T10:00:00.000Z",
          models: [
            { id: "wsHost=evil.example", label: "spoofed" },
            { id: "quick-fast", label: "x".repeat(200) },
          ],
        }),
      );
      const snapshot = readUpstreamModelCache(dir);
      assert.ok(snapshot);
      assert.deepEqual(snapshot.models.map((m) => m.id), ["quick-fast"]);
      assert.equal(snapshot.models[0]?.label.length, 80);

      writeFileSync(
        path.join(dir, UPSTREAM_MODEL_CACHE_FILE),
        JSON.stringify({
          source: "fetched",
          fetchedAt: "2026-12-16T10:00:00.000Z",
          models: [{ id: "region=us-east-1", label: "spoofed" }],
        }),
      );
      assert.equal(readUpstreamModelCache(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("upstream model refresh", () => {
  it("caches a successful pull and reports it as fetched", async () => {
    const dir = tempDir("q2a-upstream-refresh-");
    try {
      const result = await refreshUpstreamModelCatalog({
        dataDir: dir,
        keyPool: poolOf("oauth:first"),
        now: () => Date.parse("2026-12-16T12:00:00.000Z"),
        fetcher: async () => [
          { mode: "fast", label: "Fast" },
          { mode: "smart", label: "Upstream Smart" },
          { mode: "advanced", label: "Advanced" },
        ],
      });
      assert.equal(result.snapshot.source, "fetched");
      assert.equal(result.cached, true);
      assert.equal(result.attempts, 1);
      assert.equal(result.error, undefined);
      assert.equal(result.snapshot.fetchedAt, "2026-12-16T12:00:00.000Z");
      assert.deepEqual(result.snapshot.models.map((m) => m.id), ["quick-fast", "quick-smart"]);
      assert.equal(result.snapshot.models[1]?.label, "Upstream Smart");

      assert.deepEqual(readUpstreamModelCache(dir), result.snapshot);
      assert.equal(currentUpstreamModelSnapshot(dir).source, "fetched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tries the next credential after a failure", async () => {
    const dir = tempDir("q2a-upstream-retry-");
    try {
      const seen: string[] = [];
      const result = await refreshUpstreamModelCatalog({
        dataDir: dir,
        keyPool: poolOf("oauth:broken", "oauth:good"),
        fetcher: async ({ credential }) => {
          seen.push(credential);
          if (credential === "oauth:broken") throw new Error("401 invalid_grant");
          return [{ mode: "balanced", label: "Balanced" }];
        },
      });
      assert.equal(result.snapshot.source, "fetched");
      assert.equal(result.attempts, 2);
      assert.deepEqual(seen, ["oauth:broken", "oauth:good"]);
      assert.equal(result.error, "401 invalid_grant");
      assert.deepEqual(result.snapshot.models.map((m) => m.id), ["quick-balanced"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades to the builtin catalog on failure without clobbering an existing cache", async () => {
    const dir = tempDir("q2a-upstream-fallback-");
    try {
      const previous = {
        models: [{ id: "quick-fast", label: "Cached Fast" }],
        source: "fetched" as const,
        fetchedAt: "2026-12-15T08:00:00.000Z",
      };
      assert.equal(writeUpstreamModelCache(dir, previous), true);

      const result = await refreshUpstreamModelCatalog({
        dataDir: dir,
        keyPool: poolOf("oauth:broken"),
        now: () => Date.parse("2026-12-16T12:00:00.000Z"),
        fetcher: async () => {
          throw new Error("upstream unreachable");
        },
      });
      assert.equal(result.snapshot.source, "builtin");
      assert.equal(result.cached, false);
      assert.equal(result.attempts, 1);
      assert.match(result.error ?? "", /upstream unreachable/);
      assert.deepEqual(result.snapshot.models.map((m) => m.id), ["quick-fast", "quick-balanced", "quick-balanced-think", "quick-smart", "quick-smart-think", "quick-opus55", "quick-opus55-think", "quick-advanced"]);
      assert.deepEqual(readUpstreamModelCache(dir), previous);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the pool has no enabled credential and when upstream returns no known slot", async () => {
    const dir = tempDir("q2a-upstream-empty-");
    try {
      const noKeys = await refreshUpstreamModelCatalog({ dataDir: dir, keyPool: poolOf() });
      assert.equal(noKeys.snapshot.source, "builtin");
      assert.equal(noKeys.attempts, 0);
      assert.equal(noKeys.error, "no enabled upstream credentials");

      const emptyPull = await refreshUpstreamModelCatalog({
        dataDir: dir,
        keyPool: poolOf("oauth:first"),
        fetcher: async () => [{ mode: "advanced", label: "Advanced" }],
      });
      assert.equal(emptyPull.snapshot.source, "builtin");
      assert.match(emptyPull.error ?? "", /no known model slots/);
      assert.equal(readUpstreamModelCache(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("admin upstream model routes", () => {
  it("matches observed models to execution effort even if thinking deltas were hidden", () => {
    const observed = observeTierModels([
      { agentMode: "smart", thinkingEffort: "high", hasThinking: false, metrics: { resolvedModel: "smart-thinking" } },
      { agentMode: "smart", thinkingEffort: "off", hasThinking: true, metrics: { resolvedModel: "smart-base" } },
      { agentMode: "balanced", hasThinking: true, metrics: { resolvedModel: "legacy-thinking" } },
      { agentMode: "balanced", hasThinking: false, metrics: { resolvedModel: "legacy-base" } },
      { agentMode: "smart", canonicalModel: "quick-opus55", thinkingEffort: "medium", metrics: { resolvedModel: "task" } },
    ]);
    assert.equal(observed["quick-smart-think"].upstreamModel, "smart-thinking");
    assert.equal(observed["quick-smart"].upstreamModel, "smart-base");
    assert.equal(observed["quick-balanced-think"].upstreamModel, "legacy-thinking");
    assert.equal(observed["quick-balanced"].upstreamModel, "legacy-base");
    assert.equal(observed["quick-opus55-think"].upstreamModel, "task");
  });

  it("reports the configured tier on admin models without rewriting aliases or saved targets", async (t) => {
    const store = new ModelMappingStore();
    installModelMappingStore(store);
    t.after(_resetModelMappingStoresForTest);
    const readTargets = async (taskLaneEnabled: boolean) => {
      const { res, captured } = fakeResponse();
      const ctx = fakeContext({ captured });
      ctx.keyPool = {
        enabledKeyCount: () => 0,
        getSettings: () => ({ taskLaneEnabled }),
      } as unknown as WebAdminContext["keyPool"];
      ctx.modelAccess = new ModelAccessController({ disabledModels: [] }, { getTaskLaneEnabled: () => taskLaneEnabled });
      await tryHandleAdminSettingsRoutes({ method: "GET" } as http.IncomingMessage, res, "/v1/admin/models", new AbortController().signal, ctx);
      assert.equal(captured.status, 200);
      const { models } = captured.payload as { models: Array<{ id: string; routeTarget?: string }> };
      return new Map(models.map((model) => [model.id, model.routeTarget]));
    };

    const standard = await readTargets(false);
    assert.equal(standard.get("claude-haiku-5-5"), "quick-fast");
    assert.equal(standard.get("claude-sonnet-5-5-think"), "quick-balanced-think");
    assert.equal(standard.get("claude-opus-5-5"), "quick-smart");
    assert.equal(standard.get("claude-opus-5-5-think"), "quick-smart-think");
    assert.equal((await readTargets(true)).get("claude-opus-5-5"), "quick-opus55");
    store.replace([
      { external: "claude-opus-5-5", target: "quick-smart" },
      { external: "my-task", target: "quick-opus55-think" },
      { external: "my-strong", target: "claude-opus-5-5-high" },
      { external: "claude-haiku-5-5", target: "quick-fast", enabled: false },
    ]);
    const before = store.view();
    const custom = await readTargets(true);
    assert.equal(custom.get("claude-opus-5-5"), "quick-smart");
    assert.equal(custom.get("my-task"), "quick-opus55-think");
    assert.equal(custom.get("my-strong"), "quick-smart-think");
    assert.ok(custom.has("claude-haiku-5-5"));
    assert.equal(custom.get("claude-haiku-5-5"), undefined);
    assert.deepEqual(store.view(), before);
  });

  it("serves GET /v1/admin/upstream-models from the cache, else the builtin snapshot", async () => {
    const dir = tempDir("q2a-upstream-route-");
    try {
      const first = fakeResponse();
      const served = await tryHandleAdminUpstreamModelRoutes(
        { method: "GET" } as http.IncomingMessage,
        first.res,
        "/v1/admin/upstream-models",
        fakeContext({ dataDir: dir, captured: first.captured }),
      );
      assert.equal(served, true);
      assert.equal(first.captured.status, 200);
      const payload = first.captured.payload as { source: string; models: unknown[]; fetchedAt: string };
      assert.equal(payload.source, "builtin");
      assert.ok(Number.isFinite(Date.parse(payload.fetchedAt)));
      // Every routable tier is advertised: base tiers, thinking variants, the task lane and advanced.
      assert.equal(payload.models.length, 8);
      const ids = (payload.models as Array<{ id: string }>).map((m) => m.id);
      for (const id of ["quick-fast", "quick-balanced", "quick-balanced-think", "quick-smart", "quick-smart-think", "quick-opus55", "quick-advanced"]) {
        assert.ok(ids.includes(id), `catalog must advertise ${id}`);
      }
      assert.ok(!JSON.stringify(payload).includes("wsHost"));

      const snapshot = {
        models: [{ id: "quick-balanced", label: "Balanced Cache", contextWindow: 1_000_000 }],
        source: "fetched" as const,
        fetchedAt: "2026-12-16T09:00:00.000Z",
      };
      assert.equal(writeUpstreamModelCache(dir, snapshot), true);
      const second = fakeResponse();
      await tryHandleAdminUpstreamModelRoutes(
        { method: "GET" } as http.IncomingMessage,
        second.res,
        "/v1/admin/upstream-models",
        fakeContext({ dataDir: dir, captured: second.captured }),
      );
      assert.deepEqual(second.captured.payload, snapshot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves POST /v1/admin/upstream-models/refresh and labels the degraded source", async () => {
    const dir = tempDir("q2a-upstream-route-refresh-");
    try {
      const { res, captured } = fakeResponse();
      const served = await tryHandleAdminUpstreamModelRoutes(
        { method: "POST" } as http.IncomingMessage,
        res,
        "/v1/admin/upstream-models/refresh",
        fakeContext({ dataDir: dir, captured }),
      );
      assert.equal(served, true);
      assert.equal(captured.status, 200);
      const payload = captured.payload as { source: string };
      assert.equal(payload.source, "builtin");
      assert.ok(!JSON.stringify(payload).includes("wsHost"));

      await assert.rejects(
        () =>
          tryHandleAdminUpstreamModelRoutes(
            { method: "GET" } as http.IncomingMessage,
            res,
            "/v1/admin/upstream-models/refresh",
            fakeContext({ captured }),
          ),
        (err: unknown) => (err as { status?: number }).status === 405,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("declines routes outside its domain so the admin router keeps falling through", async () => {
    const { res, captured } = fakeResponse();
    const served = await tryHandleAdminUpstreamModelRoutes(
      { method: "GET" } as http.IncomingMessage,
      res,
      "/v1/admin/models",
      fakeContext({ captured }),
    );
    assert.equal(served, false);
    assert.equal(captured.status, undefined);
  });
});
