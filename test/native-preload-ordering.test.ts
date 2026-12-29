import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { serializeOAuthCredential } from "../src/aws-quick/oauth-client.js";
import { NativeOutpostSessionPool, runNativeOutpostTurn } from "../src/core/outpost-tools/index.js";
import type { GatewayStreamEvent } from "../src/core/types.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { prepareTurnPrompts } from "../src/core/engine/turn-preparation.js";
import { loadConfigFromEnv } from "../src/core/config.js";

class ReorderedWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  closed = false;
  constructor(private readonly onMessage: (frame: Record<string, unknown>, ws: ReorderedWs) => void) { super(); }
  send(data: Buffer | Uint8Array | string): void {
    const outer = JSON.parse(Buffer.from(data).toString("utf8")) as { payload?: { payload?: string } };
    if (outer.payload?.payload) this.onMessage(JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")), this);
  }
  push(event: Record<string, unknown>): void {
    const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(event)).toString("base64") }));
    const frame = Buffer.from(encodeEventStream({ ":event-type": "rawOutputEvent", ":message-type": "event", ":content-type": "application/json" }, body));
    queueMicrotask(() => { if (!this.closed) this.emit("message", frame); });
  }
  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true; this.readyState = WebSocket.CLOSED;
    queueMicrotask(() => this.emit("close", code, Buffer.alloc(0)));
  }
  terminate(): void { this.close(1006); }
  ping(): void { queueMicrotask(() => this.emit("pong")); }
}

const apiKey = serializeOAuthCredential({ clientId: "preload-order-client", clientSecret: "synthetic-secret",
  refreshToken: "synthetic-refresh", accessToken: "synthetic-access", expiresAt: Date.now() + 3_600_000,
  region: "us-east-1", issuerUrl: "https://oidc.us-east-1.amazonaws.com", wsHost: "chat.us-east-1.quick.aws.com" });

async function run(
  output: (ws: ReorderedWs, thread: string, attempt: number) => void,
  onEvent?: (ev: GatewayStreamEvent) => void,
  signal?: AbortSignal,
) {
  const pool = new NativeOutpostSessionPool({ unregisterFn: async () => ({ unregistered: true }) });
  const events: GatewayStreamEvent[] = [];
  let attempts = 0;
  try {
    const turn = parseAnthropicMessagesRequest({ model: "quick-smart", max_tokens: 1024, stream: true,
      tools: [{ name: "lookup", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Look up the value." }] }, {}, signal);
    for await (const event of runNativeOutpostTurn({ apiKey, slotId: "slot-order", turn,
      selection: { model: "quick-smart", agentMode: "smart", thinkingEffort: "high" },
      isIncognito: false, sessionPool: pool, showRoutedModelInThinking: "false", toolStepSettleMs: 5,
      outpostApiOverrides: { putOutpost: async () => ({}), unregisterOutpost: async () => ({ unregistered: true }) },
      webSocketFactory: () => new ReorderedWs((frame, ws) => {
        const p = (frame.payload || {}) as Record<string, unknown>;
        if (frame.type === "session_connect") ws.push({ type: "connected", payload: {} });
        if (frame.type === "user_message") output(ws, String(p.thread_id), ++attempts);
      }) as unknown as WebSocket,
    })) { events.push(event); onEvent?.(event); }
    return { events, attempts };
  } catch (error) {
    Object.assign(error as object, { testEvents: events, testAttempts: attempts });
    throw error;
  } finally { await pool.disposeAll(); }
}

test("native acknowledgement reordered after reasoning/text is held and released in order without a retry", async () => {
  let acknowledged = false;
  const result = await run((ws, thread) => {
    ws.push({ type: "thinking_delta", payload: { thread_id: thread, delta: "reasoning-first" } });
    ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "First " } });
    setTimeout(() => {
      acknowledged = true;
      ws.push({ type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
      ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "second." } });
      ws.push({ type: "message_complete", payload: { thread_id: thread } });
    }, 15);
  }, () => { assert.equal(acknowledged, true, "unconfirmed output cannot reach the caller"); });
  assert.equal(result.attempts, 1);
  assert.equal(result.events.filter(e => e.type === "text").map(e => e.type === "text" ? e.text : "").join(""), "First second.");
});

test("a negative acknowledgement discards buffered output and retries with a fresh native session", async () => {
  const result = await run((ws, thread, attempt) => {
    if (attempt === 1) {
      ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "unconfirmed-output" } });
      ws.push({ type: "aqe_preload_complete", payload: { skill: "client_tools", success: false } });
    } else {
      ws.push({ type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
      ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "confirmed answer" } });
      ws.push({ type: "message_complete", payload: { thread_id: thread } });
    }
  });
  assert.equal(result.attempts, 2);
  assert.equal(JSON.stringify(result.events).includes("unconfirmed-output"), false);
  assert.ok(JSON.stringify(result.events).includes("confirmed answer"));
});

test("missing preload acknowledgement retains the existing retry budget and never emits buffered text", async () => {
  await assert.rejects(run((ws, thread) => {
    ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "unconfirmed-output" } });
  }), (error: { code?: string; testAttempts?: number; testEvents?: unknown[] }) => {
    assert.equal(error.code, "skill_preload_failed");
    assert.equal(error.testAttempts, 3);
    assert.deepEqual(error.testEvents, []);
    return true;
  });
});

test("foreign native tool calls are still blocked immediately before preload acknowledgement", async () => {
  await assert.rejects(run((ws) => {
    ws.push({ type: "tool_call", payload: { thread_id: "other-session", tool_call_id: "foreign-call", tool_name: "lookup",
      arguments: { _quickwork: { offload_session_id: "other-session" } } } });
  }), (error: { code?: string; testAttempts?: number; testEvents?: unknown[] }) => {
    assert.equal(error.code, "cloud_tool_blocked");
    assert.equal(error.testAttempts, 1);
    assert.deepEqual(error.testEvents, []);
    return true;
  });
});

test("oversized pre-acknowledgement output cannot bypass confirmation or grow the buffer without bounds", async () => {
  await assert.rejects(run((ws, thread) => {
    ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "x".repeat(17_000) } });
  }), (error: { code?: string; testEvents?: unknown[] }) => {
    assert.equal(error.code, "skill_preload_failed");
    assert.deepEqual(error.testEvents, []);
    return true;
  });
});

test("client cancellation discards pending preload output without consuming another attempt", async () => {
  const controller = new AbortController();
  await assert.rejects(run((ws, thread) => {
    ws.push({ type: "text_delta", payload: { thread_id: thread, delta: "pending output" } });
    setTimeout(() => controller.abort(), 10);
  }, undefined, controller.signal), (error: { code?: string; testAttempts?: number; testEvents?: unknown[] }) => {
    assert.equal(error.code, "client_aborted");
    assert.equal(error.testAttempts, 1);
    assert.deepEqual(error.testEvents, []);
    return true;
  });
});

test("tool-less file generation stays inline for gateway-managed agents without changing operator agents", () => {
  const turn = parseAnthropicMessagesRequest({ model: "quick-smart", max_tokens: 1024,
    messages: [{ role: "user", content: "Generate report.md." }] });
  const config = loadConfigFromEnv({});
  const base = { turn, config, selection: { model: "quick-smart", agentMode: "smart" as const, thinkingEffort: "high" as const },
    slotId: "slot-preferences", normalizedChatAgentId: "agent-id" };
  const initial = prepareTurnPrompts({ ...base, isAutoCodingAssistant: true });
  assert.equal(initial.customPrompt, null);
  const managed = prepareTurnPrompts({ ...base, isAutoCodingAssistant: true, turnOpts: { forceDisableCloudToolsNote: true } });
  assert.match(managed.customPrompt || "", /complete contents inline/);
  assert.match(managed.customPrompt || "", /do not create cloud files/);
  const operator = prepareTurnPrompts({ ...base, isAutoCodingAssistant: false });
  assert.doesNotMatch(operator.customPrompt || "", /No client file-writing tool was supplied/);
  const sandboxAllowed = prepareTurnPrompts({ ...base, isAutoCodingAssistant: true, config: { ...config, allowCloudSandboxTools: true } });
  assert.doesNotMatch(sandboxAllowed.customPrompt || "", /No client file-writing tool was supplied/);
});
