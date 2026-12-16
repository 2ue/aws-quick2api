import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";
import type { GatewayStreamEvent, ParsedProtocolTurn } from "../src/core/types.js";

/**
 * `/nocache/v1/...` is the route-level cache opt-out: the prefix must resolve onto the normal
 * API route and mark the turn so task-lane / session affinity reuse is skipped.
 */
test("nocache route prefix resolves onto the normal API and flags the turn", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-nocache-prefix-"));
  const captured: ParsedProtocolTurn[] = [];
  const config = loadConfigFromEnv({
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: dir,
    GATEWAY_TOKEN: "test-key",
    ADMIN_PASSWORD: "AdminNoCachePrefix123!",
    ENABLE_DASHBOARD: "false",
  });
  const gateway = createGatewayServer({
    config,
    turnExecutor: async function* (turn: ParsedProtocolTurn): AsyncGenerator<GatewayStreamEvent> {
      captured.push(turn);
      yield { type: "text", text: "prefix-ok" } as GatewayStreamEvent;
      yield { type: "done", stopReason: "stop" } as GatewayStreamEvent;
    },
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (gateway.server.address() as net.AddressInfo).port;
  const send = async (route: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-key", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
    });
    return { status: res.status, body: await res.text() };
  };
  try {
    const plain = await send("/v1/messages");
    assert.equal(plain.status, 200);
    assert.equal(captured.length, 1);
    assert.ok(!captured[0]?.noCache, "plain route must not set noCache");

    const prefixed = await send("/nocache/v1/messages");
    assert.equal(prefixed.status, 200, "prefixed route must resolve onto /v1/messages, not 404");
    assert.equal(captured.length, 2);
    assert.equal(captured[1]?.noCache, true, "prefixed route must flag the turn for cache bypass");
    assert.equal(captured[1]?.requestedModel, "claude-sonnet-5-5");
  } finally {
    await new Promise<void>((resolve) => gateway.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
