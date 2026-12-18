import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import {
  GatewayError,
  clientVisibleModelId,
  publicModelId,
  sanitizeClientErrorMessage,
  sanitizeClientThinkingText,
  type GatewayStreamEvent,
} from "../src/core/types.js";
import type { SDKModel } from "../src/aws-quick/types.js";
import { createGatewayServer, type GatewayServerOptions } from "../src/server.js";
import { _resetModelMappingRuntimeForTest } from "../src/services/model-router.js";

const CLIENT_TOKEN = "gw-tok-a5-visibility";

/** Anything upstream-flavoured that must never reach a protocol client. */
const LEAK_RE = /quick-|us\.anthropic|anthropic\.[a-z]|quicksight|outpost|wshost|slotId|\barn:aws:/i;

function leakOf(text: string): string[] {
  return text.match(new RegExp(LEAK_RE.source, "gi")) ?? [];
}

function mockModel(id: string, name?: string): SDKModel {
  return {
    id,
    ...(name ? { name, displayName: name } : {}),
    agentMode: "balanced",
    thinkingEffort: "off",
  } as unknown as SDKModel;
}

async function withGateway(
  opts: {
    turnExecutor?: GatewayServerOptions["turnExecutor"];
    modelListFetcher?: GatewayServerOptions["modelListFetcher"];
    env?: Record<string, string>;
    modelMappings?: Array<{ external: string; target: string; enabled?: boolean }>;
  },
  fn: (baseUrl: string, gateway: ReturnType<typeof createGatewayServer>) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aq-a5-"));
  try {
    const { env, modelMappings, ...serverOptions } = opts;
    const envPath = path.join(dir, ".env");
    writeFileSync(envPath, `GATEWAY_TOKENS=${CLIENT_TOKEN}\n`, "utf8");
    if (modelMappings) {
      writeFileSync(path.join(dir, "model-mappings.json"), JSON.stringify({
        v: 2,
        mappings: modelMappings,
        updatedAt: new Date().toISOString(),
      }), "utf8");
    }
    const config = loadConfigFromEnv({ GATEWAY_TOKENS: CLIENT_TOKEN, DATA_DIR: dir, ...env }, envPath);
    _resetModelMappingRuntimeForTest();
    const gw = createGatewayServer({ config, ...serverOptions });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (gw.server.address() as { port: number }).port;
      await fn(`http://127.0.0.1:${port}`, gw);
    } finally {
      await gw.close();
      _resetModelMappingRuntimeForTest();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function anthropicHeaders(): Record<string, string> {
  return {
    "x-api-key": CLIENT_TOKEN,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  };
}

async function readSse(res: Response): Promise<string> {
  return await res.text();
}

describe("client-visible surface hides upstream identity", () => {
  it("projects every /v1/models entry into the claude-* space and drops upstream duplicates", async () => {
    const fetcher = async (): Promise<SDKModel[]> => [
      mockModel("us.anthropic.claude-sonnet-5-5", "Claude Sonnet 5.5 via Quick"),
      mockModel("quick-smart", "Quick Opus 5.5"),
      mockModel("quick-opus55", "Quick Opus 5.5 (Experimental Task Lane)"),
      mockModel("claude-haiku-5-5", "Claude Haiku 5.5 via Quick"),
      mockModel("gpt-4o", "GPT-4o"),
    ];
    await withGateway({ modelListFetcher: fetcher }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.deepEqual(leakOf(raw), [], `upstream leak in /v1/models: ${raw}`);
      const body = JSON.parse(raw) as {
        object: string;
        data: Array<{ id: string; owned_by: string; name?: string }>;
      };
      assert.equal(body.object, "list");
      for (const entry of body.data) {
        assert.match(entry.id, /^claude-/, `non-Claude model id leaked: ${entry.id}`);
        assert.equal(entry.owned_by, "anthropic");
        assert.doesNotMatch(entry.name ?? "", /quick/i);
      }
      const ids = body.data.map((m) => m.id);
      assert.equal(new Set(ids).size, ids.length, `duplicate public ids: ${ids.join(", ")}`);
      assert.ok(ids.includes("claude-opus-5-5"));
      assert.ok(ids.includes("claude-sonnet-5-5"));
      assert.ok(!ids.includes("gpt-4o"), "non-Claude ids are not part of the public catalog");
    });
  });

  it("returns Anthropic-shaped model entries with Claude display names only", async () => {
    const fetcher = async (): Promise<SDKModel[]> => [
      mockModel("quick-balanced", "Claude Sonnet 5.5 via Quick"),
    ];
    await withGateway({ modelListFetcher: fetcher }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/models`, { headers: anthropicHeaders() });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.deepEqual(leakOf(raw), [], `upstream leak in Anthropic /v1/models: ${raw}`);
      const body = JSON.parse(raw) as {
        data: Array<{ type: string; id: string; display_name: string }>;
        has_more: boolean;
      };
      assert.equal(body.has_more, false);
      assert.equal(body.data[0]?.type, "model");
      assert.match(body.data[0]?.id ?? "", /^claude-/);
      assert.doesNotMatch(body.data[0]?.display_name ?? "", /quick/i);
    });
  });

  it("echoes the exact requested model on public responses and keeps the actual model in admin traces", async () => {
    const events: GatewayStreamEvent[] = [
      { type: "text", text: "ok" },
      {
        type: "usage",
        metrics: {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          resolvedModel: "us.anthropic.claude-opus-5-5",
        },
      },
      { type: "done", stopReason: "stop" },
    ];
    const turnExecutor: GatewayOptionsTurnExecutor = async function* () {
      for (const ev of events) yield ev;
    };
    const requestedModel = "tenant-opus-alias";
    const actualModel = "us.anthropic.claude-opus-5-5";
    await withGateway({
      turnExecutor,
      env: { ADMIN_PASSWORD: "visibility-admin-password", SHOW_THINKING_CONTENT: "true" },
      modelMappings: [{ external: requestedModel, target: "quick-smart" }],
    }, async (baseUrl, gateway) => {
      for (const route of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
        for (const stream of [false, true]) {
          const body = route === "/v1/responses"
            ? { model: requestedModel, max_output_tokens: 16, input: "hi", stream }
            : { model: requestedModel, max_tokens: 16, messages: [{ role: "user", content: "hi" }], stream };
          const headers = route === "/v1/messages"
            ? anthropicHeaders()
            : { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "application/json" };
          const res = await fetch(`${baseUrl}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
          const raw = await res.text();
          assert.equal(res.status, 200, `${route} stream=${stream}: ${raw}`);
          assert.ok(raw.includes(requestedModel), `${route} stream=${stream} must return the requested id`);
          assert.ok(!raw.includes(actualModel), `${route} stream=${stream} leaked the actual model`);
          assert.ok(!raw.includes("system_fingerprint"), `${route} stream=${stream} returned a diagnostic field`);
          assert.equal(res.headers.has("x-gateway-routed-model"), false);
          assert.equal(res.headers.has("x-quick-routed-model"), false);
          assert.doesNotMatch(res.headers.get("access-control-expose-headers") || "", /routed-model/i);
          if (!stream) {
            const response = JSON.parse(raw) as Record<string, unknown>;
            assert.equal(response.model, requestedModel, route);
            if (route === "/v1/messages") {
              assert.deepEqual(Object.keys(response.usage as object).sort(), [
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
                "input_tokens",
                "output_tokens",
              ]);
            }
          }
        }
      }

      const admin = await fetch(`${baseUrl}/v1/admin/logs`, { headers: { authorization: "Bearer visibility-admin-password" } });
      assert.equal(admin.status, 200);
      const logs = await admin.json() as { logs: Array<{ requestedModel: string; routingTier?: string; metrics?: { resolvedModel?: string } }> };
      const matching = logs.logs.filter((entry) => entry.requestedModel === requestedModel);
      assert.equal(matching.length, 6);
      assert.ok(matching.every((entry) => entry.routingTier === "quick-smart" && entry.metrics?.resolvedModel === actualModel));
      const overview = await fetch(`${baseUrl}/v1/admin/overview?range=today`, {
        headers: { authorization: "Bearer visibility-admin-password" },
      });
      assert.equal(overview.status, 200);
      const overviewData = await overview.json() as {
        recent: Array<{ model: string; routingTier?: string; actualModel?: string }>;
      };
      const usageRow = overviewData.recent.find((entry) => entry.model === requestedModel);
      assert.equal(usageRow?.routingTier, "quick-smart");
      assert.equal(usageRow?.actualModel, actualModel);

      gateway.engine.executeTurnWithPool = async function* () {
        yield* events;
      };
      const playground = await fetch(`${baseUrl}/v1/admin/playground`, {
        method: "POST",
        headers: { authorization: "Bearer visibility-admin-password", "content-type": "application/json" },
        body: JSON.stringify({ model: requestedModel, prompt: "hi" }),
      });
      assert.equal(playground.status, 200);
      const playgroundResult = await playground.json() as { model: string; actualModel?: string };
      assert.equal(playgroundResult.model, requestedModel);
      assert.equal(playgroundResult.actualModel, actualModel);
    });
  });

  it("sanitizes SSE model fields, thinking routing headers and signatures", async () => {
    const turnExecutor: GatewayOptionsTurnExecutor = async function* () {
      yield {
        type: "thinking",
        text: "[AWS Quick] mode=smart · effort=high · routed=us.anthropic.claude-opus-5-5\n\nStep 1: analyze.",
      };
      yield { type: "text", text: "Answer." };
      yield {
        type: "usage",
        metrics: {
          inputTokens: 20,
          outputTokens: 4,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          resolvedModel: "us.anthropic.claude-opus-5-5",
        },
      };
      yield { type: "done", stopReason: "stop" };
    };
    await withGateway({ turnExecutor, env: { SHOW_THINKING_CONTENT: "true" } }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: anthropicHeaders(),
        body: JSON.stringify({
          model: "claude-opus-5-5-think",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(res.status, 200);
      const raw = await readSse(res);
      assert.deepEqual(leakOf(raw), [], `upstream leak in /v1/messages SSE: ${raw}`);
      assert.ok(raw.includes('"model":"claude-opus-5-5-think"'), "message_start must echo the Claude id");
      assert.ok(!raw.includes("aws-quick"), "thinking signature must not be vendor-branded");
      assert.ok(raw.includes("Step 1: analyze."), "real thinking text must survive header stripping");
      assert.ok(!raw.includes("[AWS Quick]"), "routing header must be stripped before the client");
      assert.ok(raw.includes('"input_tokens"'), "standard usage fields must be present");
    });
  });

  it("keeps status/type/code but neutralizes upstream details in error bodies", async () => {
    const upstreamError = new GatewayError(
      "AWS Quick error: [LimitExceededException] Too many active connections for us.anthropic.claude-opus-5-5 " +
        "(wsHost=abc.quicksight.aws.amazon.com, region=us-east-1, slotId=slot_1, account 123456789012).",
      502,
      "upstream_error",
    );
    const turnExecutor: GatewayOptionsTurnExecutor = async function* () {
      throw upstreamError;
    };
    await withGateway({ turnExecutor }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: anthropicHeaders(),
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 502);
      const raw = await res.text();
      assert.deepEqual(leakOf(raw), [], `upstream leak in error body: ${raw}`);
      const body = JSON.parse(raw) as { type: string; error: { type: string; code: string; message: string } };
      assert.equal(body.type, "error");
      assert.equal(body.error.type, "api_error");
      assert.equal(body.error.code, "upstream_error");
      assert.ok(body.error.message.length > 0);
    });
  });

  it("sanitizes mid-stream SSE error frames", async () => {
    const turnExecutor: GatewayOptionsTurnExecutor = async function* () {
      yield { type: "text", text: "partial" };
      throw new GatewayError(
        "AWS Quick stream failed at wss://qbsproxy.us-east-1.aws.amazon.com/ws (slotId=slot_9, quicksight agent).",
        502,
        "upstream_error",
      );
    };
    await withGateway({ turnExecutor }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: anthropicHeaders(),
        body: JSON.stringify({
          model: "claude-sonnet-5-5",
          max_tokens: 8,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(res.status, 200);
      const raw = await readSse(res);
      assert.ok(raw.includes("event: error"), "stream error frame must still be emitted");
      assert.deepEqual(leakOf(raw), [], `upstream leak in SSE error frame: ${raw}`);
      const dataLine = raw.split("\n").find((line) => line.startsWith("data: ") && line.includes('"error"'));
      const frame = JSON.parse(dataLine!.slice("data: ".length)) as { error: { code: string; message: string } };
      assert.equal(frame.error.code, "upstream_error");
    });
  });

  it("projects /v1/models/:id aliases and upstream names onto Claude ids", async () => {
    await withGateway({}, async (baseUrl) => {
      for (const [requested, expected] of [
        ["quick-smart", "claude-opus-5-5"],
        ["us.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"],
      ] as const) {
        const res = await fetch(`${baseUrl}/v1/models/${encodeURIComponent(requested)}`, {
          headers: anthropicHeaders(),
        });
        assert.equal(res.status, 200, `detail lookup for ${requested}`);
        const raw = await res.text();
        assert.deepEqual(leakOf(raw), [], `upstream leak in model detail: ${raw}`);
        const body = JSON.parse(raw) as { id: string; type: string };
        assert.equal(body.id, expected);
        assert.equal(body.type, "model");
      }
    });
  });

  it("unit: model projection, error and thinking sanitizers", () => {
    assert.equal(publicModelId("quick-smart"), "claude-opus-5-5");
    assert.equal(publicModelId("quick-smart-think"), "claude-opus-5-5-think");
    assert.equal(publicModelId("quick/quick-balanced"), "claude-sonnet-5-5");
    assert.equal(publicModelId("[aws]-quick-fast"), "claude-haiku-5-5");
    assert.equal(publicModelId("us.anthropic.claude-opus-5-5"), "claude-opus-5-5");
    assert.equal(publicModelId("gpt-4o"), null);
    assert.equal(clientVisibleModelId("quick-advanced", "quick-opus55"), "claude-opus-5-5");

    const message = sanitizeClientErrorMessage(
      "AWS Quick upstream error at https://abc.quicksight.aws.amazon.com/x for us.anthropic.claude-opus-5-5 (slotId=slot_2, region=us-west-2)",
      502,
    );
    assert.deepEqual(leakOf(message), []);
    assert.equal(message, "The model service failed to complete the request. Please retry later.");

    assert.equal(
      sanitizeClientThinkingText("[AWS Quick] mode=smart · effort=high · routed=us.anthropic.claude-opus-5-5\n\nReal thought."),
      "Real thought.",
    );
    assert.equal(sanitizeClientThinkingText("Plain thought."), "Plain thought.");
  });
});

type GatewayOptionsTurnExecutor = NonNullable<GatewayServerOptions["turnExecutor"]>;
