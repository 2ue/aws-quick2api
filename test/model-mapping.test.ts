import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { GatewayError } from "../src/core/types.js";
import { resolveKnownModelId } from "../src/services/model-catalog.js";
import {
  _resetModelMappingStoresForTest,
  DEFAULT_MODEL_MAPPINGS,
  getModelMappingStore,
  installModelMappingStore,
  ModelMappingStore,
} from "../src/services/model-mapping-store.js";
import {
  _resetModelMappingRuntimeForTest,
  canonicalModelId,
  noCacheRequested,
  resolveModelRoute,
} from "../src/services/model-router.js";
import { createGatewayServer } from "../src/server.js";

const dirs: string[] = [];

function tempStore(): { dir: string; filePath: string; store: ModelMappingStore } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "quick-model-mappings-"));
  dirs.push(dir);
  const filePath = path.join(dir, "model-mappings.json");
  const store = new ModelMappingStore({ filePath });
  installModelMappingStore(store);
  return { dir, filePath, store };
}

function isMappingError(status: number): (err: unknown) => boolean {
  return (err) => err instanceof GatewayError && err.status === status && err.code === "invalid_model_mapping";
}

afterEach(() => {
  _resetModelMappingRuntimeForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("configurable model mappings", () => {
  it("exposes the builtin baseline derived from catalog quick ids", () => {
    assert.deepEqual(
      DEFAULT_MODEL_MAPPINGS.map((mapping) => [mapping.external, mapping.target]),
      [
        ["claude-haiku-5-5", "quick-fast"],
        ["claude-sonnet-5-5", "quick-balanced"],
        ["claude-sonnet-5-5-think", "quick-balanced-think"],
        ["claude-opus-5-5", "quick-smart"],
        ["claude-opus-5-5-think", "quick-smart-think"],
      ],
    );
    for (const mapping of DEFAULT_MODEL_MAPPINGS) {
      assert.equal(resolveKnownModelId(mapping.external), mapping.target);
      assert.equal(resolveModelRoute(mapping.external).canonicalModel, mapping.external);
    }
    assert.equal(resolveKnownModelId("claude-opus-5-5", { taskLaneEnabled: true }), "quick-opus55");
  });

  it("lets an operator override win over aliases and the task-lane redirect, case-insensitively", () => {
    const { store } = tempStore();
    const view = store.replace([
      { external: "Claude-Opus-5-5", target: "quick-opus55" },
      { external: "claude-fable-x", target: "quick-fast" },
    ]);
    assert.equal(view.mappings.length, 2);
    assert.equal(resolveKnownModelId("claude-opus-5-5"), "quick-opus55");
    assert.equal(resolveKnownModelId("CLAUDE-OPUS-5-5"), "quick-opus55");
    assert.equal(resolveKnownModelId("claude-opus-5-5", { taskLaneEnabled: true }), "quick-opus55");
    assert.equal(resolveModelRoute("claude-opus-5-5").lane, "task");
    assert.equal(resolveKnownModelId("claude-fable-x"), "quick-fast");
    assert.equal(resolveModelRoute("claude-fable-x").canonicalModel, "claude-haiku-5-5");
    assert.equal(canonicalModelId("claude-fable-x"), "claude-haiku-5-5");
  });

  it("rejects invalid targets and leaves the persisted table untouched", () => {
    const { filePath, store } = tempStore();
    store.replace([{ external: "claude-sonnet-5-5", target: "quick-balanced" }]);
    const before = store.view();
    for (const target of ["quick-nope", "quick-advanced", "claude-opus-5-5[nocache]", "quick smart"]) {
      assert.throws(() => store.replace([{ external: "claude-x", target }]), isMappingError(400), target);
    }
    assert.deepEqual(store.view(), before);
    assert.ok(!readFileSync(filePath, "utf8").includes("quick-nope"));
  });

  it("does not fall through to built-in aliases when their external mapping is disabled", () => {
    const { store } = tempStore();
    store.replace([
      { external: "Claude-Opus-5-5", target: "quick-smart", enabled: false },
      { external: "gpt-5", target: "quick-fast", enabled: false },
    ]);
    for (const id of ["claude-opus-5-5", "quick/CLAUDE-OPUS-5-5[1m]", "gpt-5", "gpt-5(high)"]) {
      assert.equal(resolveKnownModelId(id, { taskLaneEnabled: true }), null);
      assert.throws(() => resolveModelRoute(id), { code: "model_not_found", status: 404 });
    }
    assert.equal(resolveKnownModelId("quick-smart"), "quick-smart");
    assert.equal(resolveKnownModelId("claude-opus-5-5-think"), null);
  });

  it("applies saved mapping switches and target permissions to the client catalog and request paths", async () => {
    const { dir, store } = tempStore();
    const opus = "claude-opus-5-5";
    const mappings = [
      { external: opus, target: "quick-smart", enabled: false },
      { external: "studio", target: "quick-smart" },
      { external: "small", target: "quick-fast" },
      { external: "task-only", target: "quick-opus55" },
    ];
    store.replace(mappings);
    _resetModelMappingRuntimeForTest();
    const config = loadConfigFromEnv({
      GATEWAY_TOKEN: "test-key", ADMIN_PASSWORD: "test-admin", QUICK_TOKENS: "test-account",
      DATA_DIR: dir, AUTO_ENSURE_CODING_AGENT: "false", ENABLE_STANDBY_WS_POOL: "false", TASK_LANE_ENABLED: "false",
    });
    const seen: string[] = [];
    const gateway = createGatewayServer({ config, turnExecutor: async function* (turn) {
      seen.push(turn.requestedModel);
      yield { type: "text", text: "ok" };
      yield { type: "done", stopReason: "stop" };
    } });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}/v1`;
    const admin = { Authorization: "Bearer test-admin", "Content-Type": "application/json" };
    const client = { Authorization: "Bearer test-key", "Content-Type": "application/json" };
    const catalog = async (headers: Record<string, string>) => {
      const response = await fetch(base + "/models", { headers });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.doesNotMatch(body, /quick-|aws-quick|us\.anthropic/i);
      return (JSON.parse(body) as { data: { id: string }[] }).data.map((m) => m.id);
    };
    const inference = (model: string, path = "/messages") => fetch(base + path, {
      method: "POST", headers: client,
      body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: "user", content: "hello" }] }),
    });
    try {
      const ids = await catalog(client);
      assert.ok(!ids.includes(opus) && !ids.includes("task-only"));
      assert.ok(ids.includes("studio") && ids.includes("small"));
      assert.equal((await fetch(base + "/models/" + opus, { headers: client })).status, 404);
      assert.equal((await inference(opus)).status, 404);
      assert.equal((await inference(opus, "/messages/count_tokens")).status, 404);
      assert.deepEqual(seen, []);
      assert.equal((await inference("quick-smart")).status, 200);
      const detail = await fetch(base + "/models/studio", { headers: client });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json() as { id: string }).id, "studio");
      const key = gateway.clientKeys.createKey({ name: "small-only", allowAllModels: false, allowedModels: ["quick-fast"] });
      const limited = { "x-api-key": key.rawToken, "anthropic-version": "2023-06-01" };
      assert.deepEqual(await catalog(limited), ["small"]);
      assert.equal((await fetch(base + "/models/studio", { headers: limited })).status, 403);

      const saved = await fetch(base + "/admin/model-mappings", { headers: admin });
      const rows = (await saved.json() as { mappings: { external: string; enabled: boolean }[] }).mappings;
      assert.equal(rows.find((m) => m.external === opus)?.enabled, false);
      const updated = await fetch(base + "/admin/model-mappings", {
        method: "POST", headers: admin,
        body: JSON.stringify({ mappings: [{ external: opus, target: "quick-smart" }, ...mappings.slice(1)] }),
      });
      assert.equal(updated.status, 200);
      assert.ok((await catalog(client)).includes(opus));
      assert.ok(!(await catalog(limited)).includes(opus));
      assert.equal((await inference(opus)).status, 200);
      assert.deepEqual(seen, ["quick-smart", opus]);
      const disabled = await fetch(base + "/admin/model-mappings", {
        method: "POST", headers: admin, body: JSON.stringify({ mappings }),
      });
      assert.equal(disabled.status, 200);
      assert.ok(!(await catalog(client)).includes(opus));
      const persisted = new ModelMappingStore({ filePath: path.join(dir, "model-mappings.json") });
      assert.equal(persisted.lookup(opus)?.mapping.enabled, false);
      gateway.modelAccess.applyBatchUpdate({ action: "disable", models: ["quick-smart"] });
      assert.ok(!(await catalog(client)).includes("studio"));
    } finally {
      await gateway.close();
    }
  });

  it("persists operator overrides and reloads them into a fresh store", () => {
    const { filePath, store } = tempStore();
    store.replace([
      { external: "claude-opus-5-5", target: "quick-opus55" },
      { external: "gpt-5", target: "quick-fast" },
    ]);
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as { v: number; mappings: unknown[]; updatedAt: string };
    assert.equal(raw.v, 2);
    assert.equal(raw.mappings.length, 2);
    assert.equal(typeof raw.updatedAt, "string");

    const reloaded = new ModelMappingStore({ filePath });
    const persisted = reloaded.view().mappings.filter((mapping) => ["claude-opus-5-5", "gpt-5"].includes(mapping.external));
    assert.deepEqual(persisted, [
      { external: "claude-opus-5-5", target: "quick-opus55", enabled: true },
      { external: "gpt-5", target: "quick-fast", enabled: true },
    ]);
    assert.equal(reloaded.view().updatedAt, raw.updatedAt);

    // Installing the reloaded store is enough to route through it (no restart).
    installModelMappingStore(reloaded);
    assert.equal(resolveKnownModelId("gpt-5"), "quick-fast");
  });

  it("bypasses cache only through the route, the [nocache] suffix or the x-no-cache header", () => {
    const { store } = tempStore();
    store.replace([
      { external: "claude-opus-5-5", target: "quick-smart" },
      { external: "claude-sonnet-5-5", target: "quick-balanced" },
    ]);
    // A mapping never turns cache bypass on by itself.
    assert.equal(resolveModelRoute("claude-opus-5-5").noCache, undefined);
    assert.equal(resolveModelRoute("claude-opus-5-5[nocache]").noCache, true);
    assert.equal(resolveModelRoute("claude-sonnet-5-5").noCache, undefined);
    assert.equal(resolveModelRoute("claude-sonnet-5-5[nocache]").noCache, true);
    const combined = resolveModelRoute("claude-opus-5-5[nocache,effort=high]");
    assert.equal(combined.noCache, true);
    assert.equal(combined.thinkingEffort, "high");
    assert.throws(() => resolveModelRoute("claude-opus-5-5[nocache=maybe]"), /nocache/);

    assert.equal(noCacheRequested({ "x-no-cache": "1" }), true);
    assert.equal(noCacheRequested({ "x-no-cache": ["true"] }), true);
    assert.equal(noCacheRequested({ "x-no-cache": "0" }), false);
    assert.equal(noCacheRequested(undefined), false);
    assert.equal(noCacheRequested({}), false);
  });

  it("keeps hardcoded aliases and rejections working when no override exists", () => {
    assert.equal(resolveModelRoute("claude-sonnet-5-5-think").thinkingEffort, "high");
    assert.equal(resolveModelRoute("claude-sonnet-5-5-thinking-low").thinkingEffort, "low");
    assert.equal(resolveModelRoute("quick-balanced-think").thinkingEffort, "medium");
    assert.equal(resolveModelRoute("gpt-5").agentMode, "smart");
    assert.throws(() => resolveModelRoute("quick-smart[bad=high]"), /Unknown model option/);
    assert.throws(() => resolveModelRoute("claude-opus-99"), /not found/);
    assert.equal(canonicalModelId("amazon-balanced-high"), "claude-sonnet-5-5");
  });

  it("rejects duplicate external ids and malformed entries", () => {
    const { store } = tempStore();
    assert.throws(
      () => store.replace([
        { external: "claude-x", target: "quick-fast" },
        { external: "CLAUDE-X", target: "quick-fast" },
      ]),
      /Duplicate/,
    );
    assert.throws(() => store.replace([{ external: "claude x", target: "quick-fast" }]), /single model id/);
    // `noCache` is no longer a mapping field: a leftover key from an older file is ignored, not rejected.
    assert.doesNotThrow(() => store.replace([{ external: "claude-x", target: "quick-fast", noCache: "yes" } as never]));
    assert.throws(() => store.replace("nope"), /array/);
  });

  it("serves and updates mappings over the admin API without a restart", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "quick-mapping-admin-"));
    dirs.push(dir);
    const config = loadConfigFromEnv({
      GATEWAY_TOKEN: "test-key",
      ADMIN_PASSWORD: "test-admin",
      QUICK_TOKENS: "test-account",
      DATA_DIR: dir,
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const instance = createGatewayServer({ config });
    await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(instance.server.address() as { port: number }).port}`;
    const admin = { Authorization: "Bearer test-admin", "Content-Type": "application/json" };
    try {
      const initial = await fetch(`${base}/v1/admin/model-mappings`, { headers: admin });
      assert.equal(initial.status, 200);
      const initialBody = (await initial.json()) as { mappings: Array<{ external: string; target: string; noCache: boolean }>; updatedAt: string };
      assert.equal(initialBody.mappings.length, 5);
      assert.equal(typeof initialBody.updatedAt, "string");

      const posted = await fetch(`${base}/v1/admin/model-mappings`, {
        method: "POST",
        headers: admin,
        body: JSON.stringify({ mappings: [{ external: "claude-opus-5-5", target: "quick-opus55" }] }),
      });
      assert.equal(posted.status, 200);
      const postedBody = (await posted.json()) as { mappings: Array<{ external: string; target: string }> };
      assert.deepEqual(postedBody.mappings.find((mapping) => mapping.external === "claude-opus-5-5"), {
        external: "claude-opus-5-5",
        target: "quick-opus55",
        enabled: true,
      });
      // Hot effect: the same process resolves through the new table immediately.
      assert.equal(resolveModelRoute("claude-opus-5-5").quickId, "quick-opus55");

      const rejected = await fetch(`${base}/v1/admin/model-mappings`, {
        method: "POST",
        headers: admin,
        body: JSON.stringify({ mappings: [{ external: "claude-x", target: "quick-nope" }] }),
      });
      assert.equal(rejected.status, 400);
      assert.equal(resolveModelRoute("claude-opus-5-5").quickId, "quick-opus55");

      const reset = await fetch(base + "/v1/admin/model-mappings", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({ action: "reset" }),
      });
      assert.equal(reset.status, 200);
      const resetBody = await reset.json() as { mappings: Array<{ external: string }> };
      assert.equal(resetBody.mappings.length, 5);
      assert.equal(resolveModelRoute("claude-opus-5-5").quickId, "quick-smart");

      // The registry exposes the same instance the console used for `dataDir`.
      assert.equal(getModelMappingStore(path.join(dir, "model-mappings.json")).view().mappings.length, 5);
    } finally {
      await instance.close();
      _resetModelMappingStoresForTest();
    }
  });

  it("keeps an explicitly empty mapping table across restart and restores it only through reset", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "quick-mapping-empty-"));
    dirs.push(dir);
    const config = loadConfigFromEnv({
      GATEWAY_TOKEN: "test-key",
      ADMIN_PASSWORD: "test-admin",
      QUICK_TOKENS: "test-account",
      DATA_DIR: dir,
      ENABLE_DASHBOARD: "true",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
      TASK_LANE_ENABLED: "false",
    });
    const make = () => createGatewayServer({
      config,
      turnExecutor: async function* () {
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "stop" };
      },
    });
    const admin = { Authorization: "Bearer test-admin", "Content-Type": "application/json" };
    const client = { Authorization: "Bearer test-key", "Content-Type": "application/json" };
    let gateway = make();
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    let base = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
    const models = () => fetch(base + "/v1/models", { headers: client });
    const detail = () => fetch(base + "/v1/models/claude-opus-5-5", { headers: client });
    const infer = (path: string) => fetch(base + path, {
      method: "POST",
      headers: client,
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "ping" }] }),
    });
    try {
      const settingsBefore = gateway.keyPool.getSettings();
      const clear = await fetch(base + "/v1/admin/model-mappings", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({ mappings: [] }),
      });
      assert.equal(clear.status, 200);
      assert.deepEqual((await (await models()).json() as { data: unknown[] }).data, []);
      assert.equal((await detail()).status, 404);
      assert.equal((await infer("/v1/messages")).status, 404);
      assert.equal((await infer("/v1/messages/count_tokens")).status, 404);
      assert.deepEqual(gateway.keyPool.getSettings(), settingsBefore);

      await gateway.close();
      gateway = make();
      await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
      assert.deepEqual((await (await models()).json() as { data: unknown[] }).data, []);
      assert.equal((await detail()).status, 404);
      assert.equal((await infer("/v1/messages")).status, 404);
      assert.equal((await infer("/v1/messages/count_tokens")).status, 404);

      const reset = await fetch(base + "/v1/admin/model-mappings", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({ action: "reset" }),
      });
      assert.equal(reset.status, 200);
      assert.equal((await (await models()).json() as { data: Array<{ id: string }> }).data.length, 5);
      assert.equal((await detail()).status, 200);
      assert.equal((await infer("/v1/messages")).status, 200);
      assert.equal((await infer("/v1/messages/count_tokens")).status, 200);
    } finally {
      await gateway.close();
    }
  });

  it("redirects GET and HEAD / to the dashboard, and returns 404 when the dashboard is disabled", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "quick-root-redirect-"));
    dirs.push(dir);
    const launch = (enabled: boolean) => createGatewayServer({
      config: loadConfigFromEnv({
        GATEWAY_TOKEN: "test-key",
        ADMIN_PASSWORD: "test-admin",
        QUICK_TOKENS: "test-account",
        DATA_DIR: dir,
        ENABLE_DASHBOARD: String(enabled),
        AUTO_ENSURE_CODING_AGENT: "false",
      }),
    });
    let gateway = launch(true);
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    let base = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
    try {
      for (const method of ["GET", "HEAD"] as const) {
        const response = await fetch(base + "/", { method, redirect: "manual" });
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("location"), "/dashboard");
        assert.equal(await response.text(), "");
      }
      await gateway.close();
      gateway = launch(false);
      await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
      assert.equal((await fetch(base + "/", { redirect: "manual" })).status, 404);
      assert.equal((await fetch(base + "/", { method: "HEAD", redirect: "manual" })).status, 404);
    } finally {
      await gateway.close();
    }
  });
});
