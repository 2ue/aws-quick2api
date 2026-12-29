import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { decodeCloudOutputFrame, encodeCloudInputFrame } from "../src/aws-quick/event-stream-cbor.js";
import { NativeOutpostSessionPool, type NativeOutpostSession } from "../src/core/outpost-tools/outpost-session-pool.js";

class IdleWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  close(): void { this.readyState = WebSocket.CLOSED; }
  send(): void {}
  terminate(): void { this.close(); }
  ping(): void {}
}

function park(
  pool: NativeOutpostSessionPool,
  conversationKey: string,
  prefix: string | undefined,
  tag: string,
  pendingToolCallIds = ["same-call-id"],
): NativeOutpostSession {
  const session: NativeOutpostSession = {
    key: tag, scope: "client-key-a", slotId: "account-a", conversationKey,
    apiKey: "synthetic-test-api-key", ws: new IdleWs() as unknown as WebSocket,
    encodeFrame: encodeCloudInputFrame, decodeFrame: decodeCloudOutputFrame,
    outpostId: `outpost-${tag}`, threadId: `thread-${tag}`, workingSessionId: `working-${tag}`,
    deviceName: `device-${tag}`, registeredFingerprint: "tools-a", pendingToolCallIds: [],
    isIncognito: false, allowTaskStreamScope: false, expiresAt: Date.now() + 60_000,
    lastUsedAt: Date.now(), busy: true, dead: false,
  };
  pool.park(session, { pendingToolCallIds, ...(prefix ? { nextPrefixHash: prefix } : {}) });
  return session;
}

function borrow(pool: NativeOutpostSessionPool, conversationKey?: string, priorPrefixHash?: string) {
  return pool.borrowForToolResults({ scope: "client-key-a", slotId: "account-a", conversationKey,
    priorPrefixHash, trailingToolResults: [{ toolCallId: "same-call-id", content: "tool result" }],
  });
}

test("same-scope duplicate tool ids cannot resume another explicit conversation", async () => {
  const pool = new NativeOutpostSessionPool({ unregisterFn: async () => ({ unregistered: true }) });
  try {
    const first = park(pool, "conversation-one", "prefix-one", "one");
    const second = park(pool, "conversation-two", "prefix-two", "two");
    assert.equal(borrow(pool, "conversation-unknown"), null);
    assert.equal(pool.stats().parkedNativeSessions, 2);
    assert.equal(first.dead, false);
    assert.equal(second.dead, false);
    assert.equal(borrow(pool, "conversation-one", "prefix-one"), first);
    assert.equal(borrow(pool, "conversation-two", "prefix-two"), second);
  } finally { await pool.disposeAll(); }
});

test("same conversation with conflicting explicit history never borrows or retires the valid session", async () => {
  const pool = new NativeOutpostSessionPool({ unregisterFn: async () => ({ unregistered: true }) });
  try {
    const session = park(pool, "conversation-one", "prefix-current", "one", ["same-call-id", "sibling-call"]);
    assert.equal(borrow(pool, "conversation-one", "prefix-other"), null);
    assert.equal(session.dead, false);
    assert.equal(pool.stats().parkedNativeSessions, 1);
    const matched = pool.borrowForToolResults({ scope: "client-key-a", slotId: "account-a",
      conversationKey: "conversation-one", priorPrefixHash: "prefix-current",
      trailingToolResults: [{ toolCallId: "same-call-id", content: "first" }, { toolCallId: "sibling-call", content: "second" }],
    });
    assert.equal(matched, session);
  } finally { await pool.disposeAll(); }
});

test("missing optional conversation or prefix still allows an otherwise unambiguous tool-result continuation", async () => {
  for (const [storedConversation, storedPrefix, requestedConversation, requestedPrefix] of [
    ["conversation-one", "prefix-one", undefined, undefined],
    ["", undefined, "conversation-one", "prefix-one"],
    ["conversation-one", undefined, "conversation-one", "prefix-one"],
  ] as const) {
    const pool = new NativeOutpostSessionPool({ unregisterFn: async () => ({ unregistered: true }) });
    try {
      const session = park(pool, storedConversation, storedPrefix, "one");
      assert.equal(borrow(pool, requestedConversation, requestedPrefix), session);
    } finally { await pool.disposeAll(); }
  }
});
