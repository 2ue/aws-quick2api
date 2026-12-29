import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import type { OAuthCredential } from "../src/aws-quick/oauth-client.js";
import { clearAllScheduledAnchorCaches, TASK_LANE_ANCHOR_PROMPT } from "../src/aws-quick/scheduled-anchor.js";
import type { ModelSelection } from "../src/aws-quick/types.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { executeNativeOutpostBridge } from "../src/core/engine/native-outpost-bridge.js";
import { computeReportedThinkingEffort } from "../src/core/engine/turn-preparation.js";
import { buildToolWireAlias, computeModelToolName, deriveOutpostDeviceName, NativeOutpostSessionPool, runNativeOutpostTurn, type NativeOutpostApiOverrides } from "../src/core/outpost-tools/index.js";
import { TaskLaneStrategy } from "../src/core/task-lane.js";
import type { GatewayStreamEvent, ParsedProtocolTurn } from "../src/core/types.js";
import { WarmSessionPool } from "../src/core/warm-session-pool.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { UsageTracker } from "../src/services/usage-tracker.js";

const cred: OAuthCredential = {
  accessToken: "adaptive-test-token", refreshToken: "adaptive-test-refresh", clientId: "adaptive-isolation-client",
  clientSecret: "adaptive-test-secret", region: "us-east-1", issuerUrl: "https://oidc.us-east-1.amazonaws.com",
  wsHost: "chat.us-east-1.quick.aws.com", expiresAt: Date.now() + 3_600_000,
};
const apiKey = `oauth:${Buffer.from(JSON.stringify(cred)).toString("base64")}`;
const tools = [{ name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }];

function makeTurn(withResult = false): ParsedProtocolTurn {
  const turn = parseAnthropicMessagesRequest({
    model: "quick-smart", max_tokens: 1024, tools,
    thinking: { type: "adaptive", display: "omitted" },
    messages: withResult ? [
      { role: "user", content: "Read the config." },
      { role: "assistant", content: [{ type: "tool_use", id: "call_config", name: "Read", input: { file_path: "config.json" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_config", content: "CONFIG_RESULT_MARKER" }] },
    ] : [{ role: "user", content: "Read the config." }],
  });
  turn.scope = "adaptive-isolation-client";
  turn.conversationKey = "conversation-config";
  return turn;
}

class MockWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  closed = false;
  sent: Record<string, unknown>[] = [];
  constructor(private readonly onFrame: (frame: Record<string, unknown>, ws: MockWs) => void) { super(); }
  send(data: Buffer | Uint8Array | string): void {
    const outer = JSON.parse(Buffer.from(data).toString("utf8")) as { payload?: { payload?: string } };
    if (!outer.payload?.payload) return;
    const frame = JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")) as Record<string, unknown>;
    this.sent.push(frame);
    this.onFrame(frame, this);
  }
  push(ev: Record<string, unknown>): void {
    const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(ev)).toString("base64") }));
    const frame = Buffer.from(encodeEventStream({ ":event-type": "rawOutputEvent", ":message-type": "event", ":content-type": "application/json" }, body));
    queueMicrotask(() => { if (!this.closed) this.emit("message", frame); });
  }
  ping(): void { queueMicrotask(() => { if (!this.closed) this.emit("pong"); }); }
  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    queueMicrotask(() => this.emit("close", code, Buffer.alloc(0)));
  }
  terminate(): void { this.close(1006); }
}

async function collect(events: AsyncIterable<GatewayStreamEvent>): Promise<GatewayStreamEvent[]> {
  const out: GatewayStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function makeToolFactory(sockets: MockWs[]): () => WebSocket {
  return () => {
    const ws = new MockWs((frame, sock) => {
      const p = (frame.payload ?? {}) as Record<string, unknown>;
      if (frame.type === "session_connect") sock.push({ type: "connected", payload: {} });
      if (frame.type !== "user_message") return;
      const threadId = String(p.thread_id);
      sock.push({ type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
      sock.push({ type: "tool_start", payload: { thread_id: threadId, tool_id: "read-start", tool_name: computeModelToolName(deriveOutpostDeviceName(threadId), "Read") } });
      sock.push({ type: "turn_usage", payload: { thread_id: threadId, input_tokens: 100, output_tokens: 10 } });
      sock.push({ type: "tool_call", payload: { thread_id: threadId, tool_call_id: "call_config", tool_name: buildToolWireAlias("Read"), arguments: { file_path: "config.json", _quickwork: { offload_session_id: threadId } } } });
    });
    sockets.push(ws);
    return ws as unknown as WebSocket;
  };
}

const overrides: NativeOutpostApiOverrides = {
  putOutpost: async () => ({}), unregisterOutpost: async () => ({ unregistered: true }),
};

test("native noCache does not park a completed tool call", async () => {
  const sockets: MockWs[] = [];
  const pool = new NativeOutpostSessionPool({ unregisterFn: overrides.unregisterOutpost });
  const turn = makeTurn();
  turn.noCache = true;
  try {
    const events = await collect(runNativeOutpostTurn({ apiKey, slotId: "slot_nocache", turn,
      selection: { model: "quick-smart", agentMode: "smart", thinkingEffort: "high" },
      isIncognito: false, sessionPool: pool, webSocketFactory: makeToolFactory(sockets), outpostApiOverrides: overrides,
    }));
    assert.equal(events.some((e) => e.type === "tool_call_end"), true);
    assert.equal(pool.stats().parkedNativeSessions, 0);
    assert.equal(sockets[0]?.closed, true);
  } finally { await pool.disposeAll(); }
});

test("native noCache skips parked tool-result WS and imports complete history on a fresh WS", async () => {
  const sockets: MockWs[] = [];
  const pool = new NativeOutpostSessionPool({ unregisterFn: overrides.unregisterOutpost });
  const selection = { model: "quick-smart", agentMode: "smart" as const, thinkingEffort: "high" };
  try {
    await collect(runNativeOutpostTurn({ apiKey, slotId: "slot_nocache_resume", turn: makeTurn(), selection,
      isIncognito: false, sessionPool: pool, webSocketFactory: makeToolFactory(sockets), outpostApiOverrides: overrides,
    }));
    assert.equal(pool.stats().parkedNativeSessions, 1);
    const originalSocket = sockets[0]!;
    let importedHistory = "";
    const turn = makeTurn(true);
    turn.noCache = true;
    turn.conversationKey = undefined;
    turn.currentInputPrefixHash = undefined;
    const factory = () => {
      const ws = new MockWs((frame, sock) => {
        const p = (frame.payload ?? {}) as Record<string, unknown>;
        if (frame.type === "session_connect") sock.push({ type: "connected", payload: {} });
        if (frame.type === "user_message") {
          sock.push({ type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
          sock.push({ type: "text_delta", payload: { thread_id: p.thread_id, delta: "Config verified." } });
          sock.push({ type: "message_complete", payload: { thread_id: p.thread_id } });
        }
      });
      sockets.push(ws);
      return ws as unknown as WebSocket;
    };
    const events = await collect(runNativeOutpostTurn({ apiKey, slotId: "slot_nocache_resume", turn, selection,
      structuredHistory: turn.structuredHistory, isIncognito: false, sessionPool: pool, webSocketFactory: factory,
      outpostApiOverrides: { ...overrides, importNativeSessionHistory: async (_cred, input) => {
        importedHistory = JSON.stringify(input.events);
        return { importedEvents: input.events.length, batches: 1 };
      } },
    }));
    assert.equal(sockets.length, 2);
    assert.equal(originalSocket.sent.some((f) => f.type === "tool_result"), false);
    assert.match(importedHistory, /CONFIG_RESULT_MARKER/);
    assert.match(importedHistory, /call_config/);
    assert.equal(events.some((e) => e.type === "text" && e.text === "Config verified."), true);
  } finally { await pool.disposeAll(); }
});

test("adaptive omitted uses the resolved scheduled anchor effort in legacy and native lanes", async () => {
  clearAllScheduledAnchorCaches();
  const originalFetch = globalThis.fetch;
  const created: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url, init) => {
    const outer = JSON.parse(String(init?.body ?? "{}")) as { eventBody?: { invokeAgent?: { body?: string | Record<string, unknown> } } };
    const body = outer.eventBody?.invokeAgent?.body ?? {};
    const rpc = (typeof body === "string" ? JSON.parse(body) : body) as { type?: string; payload?: Record<string, unknown> };
    let frames: unknown[] = [];
    if (rpc.type === "get_agent_configs") frames = [{ type: "agent_configs", payload: { agents: [], has_more: false } }];
    if (rpc.type === "create_agent") {
      created.push(rpc.payload ?? {});
      frames = [{ type: "agent_config_updated", payload: { success: true, agent: { id: `anchor-${rpc.payload?.thinking_effort}` } } }];
    }
    return new Response(JSON.stringify({ eventResponse: { invokeAgentResponse: { statusCode: 200, body: { frames } } } }), { status: 200 });
  }) as typeof fetch;
  const strategy = new TaskLaneStrategy();
  const nativePool = new NativeOutpostSessionPool({ unregisterFn: overrides.unregisterOutpost });
  const warmPool = new WarmSessionPool({ warmSessionTtlMs: 1000, parkedWsIdleTtlMs: 1000, maxWarmSessions: 4 });
  try {
    for (const effort of ["high", "off"] as const) {
      const turn = makeTurn();
      const selection: ModelSelection = { model: "quick-opus55", lane: "task", agentMode: "smart", thinkingEffort: effort, implicitAdaptiveOmitted: true };
      assert.equal(computeReportedThinkingEffort(turn, selection), effort);
      const handle = await strategy.prepareTurn({ selection, isOAuthAccount: true, oauthCred: cred, turn,
        customPrompt: null, hasActiveClientTools: false, runtimeConfig: { taskLaneEnabled: true, taskLaneStateful: true } });
      assert.ok(handle);
      assert.match(handle.threadId, new RegExp(`^scheduled-anchor-${effort}--`));
      handle.onTurnCompleted?.(["next-hash"]);
      handle.onTurnFinally?.();
      clearAllScheduledAnchorCaches();
      const sockets: MockWs[] = [];
      const nativeEvents = await collect(executeNativeOutpostBridge({ turn, selection, oauthCred: cred, slotId: "slot_adaptive",
        apiKey, lease: { apiKey, slotId: "slot_adaptive", maskedKey: "oauth:***", release() {} } as never,
        isIncognito: false, sanitizeMode: "false", config: { ...loadConfigFromEnv({ TASK_LANE_ENABLED: "true" }), runMaxTimeoutMs: 1000 },
        upstreamAccountIdentity: {}, onConnectedIdentity() {}, showRoutedModelInThinking: "false", onResolvedModel() {},
        nativeOutpostPool: nativePool, warmPool, usageTracker: new UsageTracker(),
        webSocketFactory: () => {
          const ws = new MockWs((frame, sock) => {
            const p = (frame.payload ?? {}) as Record<string, unknown>;
            if (frame.type === "session_connect") sock.push({ type: "connected", payload: {} });
            if (frame.type === "user_message") {
              assert.match(String(p.thread_id), new RegExp(`^scheduled-anchor-${effort}--`));
              assert.equal(p.thinking_effort, effort);
              sock.push({ scope: "task_stream", type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
              sock.push({ scope: "task_stream", type: "text_delta", payload: { thread_id: p.thread_id, delta: "Anchor verified." } });
              sock.push({ scope: "task_stream", type: "message_complete", payload: { thread_id: p.thread_id } });
            }
          });
          sockets.push(ws);
          return ws as unknown as WebSocket;
        }, outpostApiOverrides: overrides,
      }));
      assert.equal(nativeEvents.some((e) => e.type === "text" && e.text === "Anchor verified."), true);
      assert.ok(created.filter((p) => p.thinking_effort === effort).length >= 2);
      clearAllScheduledAnchorCaches();
    }
    assert.ok(created.every((p) => p.prompt_override === TASK_LANE_ANCHOR_PROMPT));
  } finally {
    globalThis.fetch = originalFetch;
    clearAllScheduledAnchorCaches();
    strategy.dispose();
    await nativePool.disposeAll();
    warmPool.disposeAll();
  }
});
