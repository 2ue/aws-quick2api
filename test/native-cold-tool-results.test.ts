import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import { NativeOutpostSessionPool, runNativeOutpostTurn, type NativeOutpostApiOverrides } from "../src/core/outpost-tools/index.js";
import type { ParsedProtocolTurn } from "../src/core/types.js";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";

const apiKey = `oauth:${Buffer.from(JSON.stringify({ accessToken: "cold-test-token", refreshToken: "cold-test-refresh", clientId: "cold-tool-results", clientSecret: "cold-secret", region: "us-east-1", wsHost: "chat.us-east-1.quick.aws.com", expiresAt: Date.now() + 3_600_000 })).toString("base64")}`;
const tools = ["get_stock", "shipping_quote"].map((name) => ({ name, input_schema: { type: "object", properties: {} } }));

class MockWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  closed = false;
  constructor(private readonly onFrame: (frame: Record<string, unknown>, ws: MockWs) => void) { super(); }
  send(data: Buffer | Uint8Array | string): void {
    const outer = JSON.parse(Buffer.from(data).toString("utf8")) as { payload?: { payload?: string } };
    if (!outer.payload?.payload) return;
    this.onFrame(JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")), this);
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

function makeTurn(results: Array<{ id: string; content: string; error?: boolean }>, toolChoice?: unknown): ParsedProtocolTurn {
  const turn = parseAnthropicMessagesRequest({
    model: "quick-opus55", max_tokens: 1024, tools,
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    messages: [
      { role: "user", content: "Check stock and shipping, then answer." },
      { role: "assistant", content: [
        { type: "tool_use", id: "stock-call", name: "get_stock", input: {} },
        { type: "tool_use", id: "shipping-call", name: "shipping_quote", input: {} },
      ] },
      { role: "user", content: [
        ...results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, ...(r.error ? { is_error: true } : {}) })),
        { type: "text", text: "Use the returned data and quote the total." },
      ] },
    ],
  });
  turn.noCache = true;
  return turn;
}

async function runCold(turn: ParsedProtocolTurn, opts: { task?: boolean; rejectImport?: boolean } = {}) {
  const pool = new NativeOutpostSessionPool({ unregisterFn: async () => ({ unregistered: true }) });
  let captured: Record<string, unknown> = {};
  let archive = "";
  let importCount = 0;
  const overrides: NativeOutpostApiOverrides = {
    putOutpost: async () => ({}), unregisterOutpost: async () => ({ unregistered: true }),
    importNativeSessionHistory: async (_cred, input) => {
      importCount += 1;
      if (opts.rejectImport) throw new Error("import unavailable");
      return { importedEvents: input.events.length, batches: 1 };
    },
    uploadOAuthTextAttachment: async (_cred, threadId, filename, content) => {
      archive = content;
      return { type: "file", name: filename, size: Buffer.byteLength(content), mimeType: "text/plain",
        path: `workspace/attached_files/${filename}`, attachmentId: `attachment-${threadId}`, contentSha256: "12".repeat(32) };
    },
  };
  try {
    const events = [];
    for await (const event of runNativeOutpostTurn({ apiKey, slotId: "cold-results-slot", turn,
      structuredHistory: turn.structuredHistory, selection: { model: "quick-opus55", agentMode: "smart", thinkingEffort: "high" },
      ...(opts.task !== false ? { taskLaneAnchorId: "anchor-high", allowTaskStreamScope: true } : {}),
      isIncognito: false, sessionPool: pool, outpostApiOverrides: overrides,
      webSocketFactory: () => new MockWs((frame, ws) => {
        const p = (frame.payload ?? {}) as Record<string, unknown>;
        if (frame.type === "session_connect") ws.push({ type: "connected", payload: {} });
        if (frame.type === "user_message") {
          captured = p;
          const scope = String(p.thread_id).startsWith("scheduled-") ? "task_stream" : "user-conversation";
          ws.push({ scope, type: "aqe_preload_complete", payload: { skill: "client_tools", success: true } });
          ws.push({ scope, type: "text_delta", payload: { thread_id: p.thread_id, delta: "Total verified." } });
          ws.push({ scope, type: "message_complete", payload: { thread_id: p.thread_id } });
        }
      }) as unknown as WebSocket,
    })) events.push(event);
    assert.equal(events.some((e) => e.type === "text" && e.text === "Total verified."), true);
    return { captured, archive, importCount };
  } finally { await pool.disposeAll(); }
}

function readResultIndex(text: string): Array<{ tool_call_id: string; tool_name?: string; status: string }> {
  const line = text.split("\n").find((value) => value.startsWith('{"tool_results":'));
  assert.ok(line, "Cold continuation must expose an explicit JSON result index");
  return JSON.parse(line).tool_results;
}

test("task noCache replay identifies completed parallel tool results without duplicating their bodies", async () => {
  const turn = makeTurn([{ id: "stock-call", content: "STOCK_BODY_MARKER" }, { id: "shipping-call", content: "SHIPPING_BODY_MARKER" }]);
  const before = JSON.stringify(turn.trailingToolResults);
  const { captured, importCount } = await runCold(turn);
  const text = String(captured.text);
  assert.deepEqual(readResultIndex(text), [
    { tool_call_id: "stock-call", tool_name: "get_stock", status: "completed" },
    { tool_call_id: "shipping-call", tool_name: "shipping_quote", status: "completed" },
  ]);
  assert.match(text, /Do not repeat a completed call solely/);
  assert.match(text, /Use the returned data and quote the total\./);
  assert.equal(text.split("STOCK_BODY_MARKER").length - 1, 1);
  assert.equal(text.split("SHIPPING_BODY_MARKER").length - 1, 1);
  assert.equal(JSON.stringify(turn.trailingToolResults), before);
  assert.match(String(captured.thread_id), /^scheduled-anchor-high--/);
  assert.equal(importCount, 0);
});

test("cold continuation distinguishes error, empty and missing results and permits corrective tools", async () => {
  for (const [result, wanted] of [[{ id: "stock-call", content: "lookup failed", error: true }, "error"], [{ id: "stock-call", content: "" }, "empty"]] as const) {
    const { captured } = await runCold(makeTurn([result]));
    const text = String(captured.text);
    assert.deepEqual(readResultIndex(text).map((r) => [r.tool_call_id, r.status]), [["stock-call", wanted], ["shipping-call", "missing"]]);
    assert.match(text, /may call tools again for missing, empty, or error results/);
  }
});

test("cold continuation keeps required and forced tool-choice instructions", async () => {
  for (const toolChoice of [{ type: "any" }, { type: "tool", name: "shipping_quote" }]) {
    const { captured } = await runCold(makeTurn([{ id: "stock-call", content: "STOCK" }, { id: "shipping-call", content: "SHIPPING" }], toolChoice));
    const text = String(captured.text);
    assert.match(text, /Honor the current REQUIRED\/FORCED tool choice/);
    assert.match(text, toolChoice.type === "any" ? /\[Tool Choice = REQUIRED\]/ : /\[Tool Choice = FORCED\]/);
    assert.equal(text.includes("Do not repeat a completed call solely"), false);
  }
});

test("large results stay single-copy in the archive while continuation index stays inline", async () => {
  const large = "LARGE_RESULT_MARKER:" + "x".repeat(110_000);
  const { captured, archive } = await runCold(makeTurn([{ id: "stock-call", content: large }, { id: "shipping-call", content: "SHIPPING" }]));
  assert.deepEqual(readResultIndex(String(captured.text)).map((r) => r.status), ["completed", "completed"]);
  assert.equal(archive.split(large).length - 1, 1);
  assert.equal(String(captured.text).includes(large), false);
  assert.match(String(captured.text), /workspace\/attached_files\//);
  assert.equal(captured.custom_prompt, undefined);
});

test("normal chat import failure gets continuation guidance, successful import keeps its native history path", async () => {
  const make = () => makeTurn([{ id: "stock-call", content: "STOCK" }, { id: "shipping-call", content: "SHIPPING" }]);
  const failed = await runCold(make(), { task: false, rejectImport: true });
  assert.equal(failed.importCount, 1);
  assert.equal(readResultIndex(String(failed.captured.custom_prompt)).length, 2);
  assert.match(String(failed.captured.text), /STOCK/);
  const imported = await runCold(make(), { task: false });
  assert.equal(imported.importCount, 1);
  assert.equal(String(imported.captured.custom_prompt).includes("# Current tool-result continuation"), false);
});
