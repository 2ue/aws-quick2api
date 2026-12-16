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
  },
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aq-a5-"));
  try {
    const { env, ...serverOptions } = opts;
    const envPath = path.join(dir, ".env");
    writeFileSync(envPath, `GATEWAY_TOKENS=${CLIENT_TOKEN}\n`, "utf8");
    const config = loadConfigFromEnv({ GATEWAY_TOKENS: CLIENT_TOKEN, DATA_DIR: dir, ...env }, envPath);
    const gw = createGatewayServer({ config, ...serverOptions });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (gw.server.address() as { port: number }).port;
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await gw.close();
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

  it("pins the /v1/messages model field to a Claude id for internal alias requests", async () => {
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
    await withGateway({ turnExecutor }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: anthropicHeaders(),
        body: JSON.stringify({ model: "quick-smart", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.deepEqual(leakOf(raw), [], `upstream leak in /v1/messages: ${raw}`);
      const body = JSON.parse(raw) as { model: string; usage: Record<string, number>; content: unknown[] };
      assert.equal(body.model, "claude-opus-5-5");
      assert.deepEqual(Object.keys(body.usage).sort(), [
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "input_tokens",
        "output_tokens",
      ]);
      for (const [name, value] of res.headers.entries()) {
        assert.doesNotMatch(name, /quick-|outpost|wshost|slot/i, `upstream header name leaked: ${name}`);
        assert.deepEqual(leakOf(value), [], `upstream leak in header ${name}: ${value}`);
      }
      assert.equal(res.headers.get("x-quick-mode"), null);
      assert.equal(res.headers.get("x-gateway-thinking-visible"), "false");
      assert.match(res.headers.get("access-control-expose-headers") ?? "", /^x-gateway-ignored-params, retry-after, x-gateway-mode/);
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
