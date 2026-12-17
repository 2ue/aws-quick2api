import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfigFromEnv } from "../src/core/config.js";
import { createGatewayServer } from "../src/server.js";

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!condition()) {
    if (performance.now() >= deadline) assert.fail("Timed out waiting for admission state");
    await delay(5);
  }
}

async function activeSession(t: TestContext, maxQueued = 1, waitTimeoutMs = 5_000) {
  const dir = mkdtempSync(join(tmpdir(), "quick-admission-"));
  const seen: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const gateway = createGatewayServer({
    config: loadConfigFromEnv({
      DATA_DIR: dir, ENABLE_DASHBOARD: "false", GATEWAY_TOKEN: "test-key", QUICK_TOKENS: "test-account",
      GLOBAL_MAX_CONCURRENT: "2", MAX_QUEUED_REQUESTS: String(maxQueued), QUEUE_WAIT_TIMEOUT_MS: String(waitTimeoutMs),
    }),
    turnExecutor: async function* (turn) {
      seen.push(turn.fullTranscriptText);
      if (turn.fullTranscriptText === "first") await hold;
      yield { type: "text", text: "ok" };
      yield { type: "done", stopReason: "stop" };
    },
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const { port } = gateway.server.address() as { port: number };
  const request = (input: string, session: string | Record<string, string>, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json",
        ...(typeof session === "string" ? { "x-session-id": session } : {}) },
      body: JSON.stringify({ model: "claude-opus-5-5", input, stream: false,
        ...(typeof session === "object" ? { metadata: session } : {}) }),
      signal,
    });
  const first = request("first", "a");
  t.after(async () => {
    release();
    await first;
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await until(() => seen.length === 1);
  const snapshot = () => gateway.admission.snapshot();
  const checkIdle = () => {
    const { active, queued, lockedSessions } = snapshot();
    assert.deepEqual({ active, queued, lockedSessions }, { active: 0, queued: 0, lockedSessions: 0 });
  };
  return { request, release, first, snapshot, seen, checkIdle };
}

async function expectQueueError(response: Response, code: string) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "2");
  assert.equal((await response.json() as { error: { code: string } }).error.code, code);
}

it("releases all capacity after a same-session HTTP request times out", async (t) => {
  const fixture = await activeSession(t, 1, 50);
  await expectQueueError(await fixture.request("timeout", "a"), "request_queue_timeout");
  fixture.release();
  assert.equal((await fixture.first).status, 200);
  assert.deepEqual(fixture.seen, ["first"]);
  fixture.checkIdle();
});

it("drops a disconnected same-session waiter without taking an active slot", async (t) => {
  const fixture = await activeSession(t);
  const controller = new AbortController();
  const canceled = fixture.request("cancel", "a", controller.signal);
  await until(() => fixture.snapshot().queued === 1);
  const rejected = assert.rejects(canceled, { name: "AbortError" });
  controller.abort();
  await rejected;
  await until(() => fixture.snapshot().queued === 0);
  assert.equal(fixture.snapshot().active, 1);
  fixture.release();
  assert.equal((await fixture.first).status, 200);
  assert.deepEqual(fixture.seen, ["first"]);
  fixture.checkIdle();
});

it("serializes a session but lets unrelated work use a free slot even with a full queue", async (t) => {
  const fixture = await activeSession(t);
  const second = fixture.request("second", "a");
  await until(() => fixture.snapshot().queued === 1);
  assert.equal(fixture.snapshot().active, 1);
  assert.equal(fixture.snapshot().lockedSessions, 1);
  await expectQueueError(await fixture.request("overflow", "a"), "request_queue_full");
  assert.equal((await fixture.request("other", "b")).status, 200);
  assert.deepEqual(fixture.seen, ["first", "other"]);
  fixture.release();
  assert.equal((await fixture.first).status, 200);
  assert.equal((await second).status, 200);
  assert.deepEqual(fixture.seen, ["first", "other", "second"]);
  fixture.checkIdle();
});

it("honors a zero-length queue for same-session conflicts", async (t) => {
  const fixture = await activeSession(t, 0, 100);
  await expectQueueError(await fixture.request("overflow", "a"), "request_queue_full");
  await expectQueueError(await fixture.request("metadata", { session_id: "a" }), "request_queue_full");
  await expectQueueError(await fixture.request("user", { user_id: JSON.stringify({ session_id: "a" }) }), "request_queue_full");
  assert.equal((await fixture.request("other", "b")).status, 200);
  fixture.release();
  assert.equal((await fixture.first).status, 200);
  fixture.checkIdle();
});
