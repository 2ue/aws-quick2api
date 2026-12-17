#!/usr/bin/env node
// Run after npm run build. All traffic goes to a disposable loopback gateway.
import "../dist/test/safe-port.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfigFromEnv } from "../dist/src/core/config.js";
import { createGatewayServer } from "../dist/src/server.js";

const capacity = 12, queueSize = 48, timeoutMs = 1500;
const routes = ["messages", "chat/completions", "responses"];
const ends = ["event: message_stop", "data: [DONE]", "event: response.completed"];
const batch = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const token = randomUUID();
const block = "x".repeat(65536);
const totals = { ok: 0, full: 0, timeout: 0, queueAbort: 0, streamAbort: 0 };
let gateway, base, gate, serial = 0, running = 0, peak = 0, hot = 0, peakHot = 0, aborted = 0, drains = 0;

async function* mockTurn(turn) {
  const id = turn.fullTranscriptText.split(" ", 1)[0];
  const isHot = id.startsWith("hot");
  peak = Math.max(peak, ++running);
  if (isHot) peakHot = Math.max(peakHot, ++hot);
  try {
    if (id.startsWith("hold") || id.startsWith("hotLeader")) await gate.promise;
    await delay(10);
    yield { type: "text", text: id };
    if (id.startsWith("slow")) {
      for (let n = 0; n < 32 && !turn.signal.aborted; n++) {
        await delay(2);
        yield { type: "text", text: block };
      }
    }
    yield { type: "done", stopReason: "stop" };
  } finally {
    if (turn.signal.aborted) aborted++;
    if (isHot) hot--;
    running--;
  }
}

async function request(kind, i, { stream = i % 6 >= 3, signal } = {}) {
  const start = performance.now();
  const id = kind + "-" + (++serial) + "-ok";
  const session = kind.startsWith("hot") ? "same-session" : id;
  const index = i % routes.length;
  const text = kind === "large" ? id + " " + block.repeat(4) : id;
  const useMetadata = index === 0;
  const res = await fetch(base + routes[index], {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json",
      ...(useMetadata ? {} : { "x-session-id": session }) },
    body: JSON.stringify({
      model: "claude-opus-5-5", stream, max_tokens: 256, output_config: { effort: "high" },
      ...(index === 2 ? { input: text } : { messages: [{ role: "user", content: text }] }),
      ...(useMetadata ? { metadata: { user_id: JSON.stringify({ session_id: session }) } } : {}),
    }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  if (kind === "timeout" || kind === "full") {
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "2");
    assert.equal((await res.json()).error.code, "request_queue_" + kind);
    totals[kind]++;
    return;
  }
  assert.equal(res.status, 200, kind + " HTTP " + res.status);
  assert.equal(res.headers.get("x-gateway-effort"), "high");
  if (kind === "slowAbort") {
    const reader = res.body.getReader();
    assert.equal((await reader.read()).done, false);
    await reader.cancel();
    totals.streamAbort++;
    return;
  }
  let body = "";
  if (kind === "slow") {
    for await (const chunk of res.body) {
      body += Buffer.from(chunk).toString();
      await delay(6);
    }
    // Responses repeats the complete text in its closing events. Count only deltas.
    let chunks = 0;
    for (const line of body.split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const e = JSON.parse(line.slice(6));
      const delta = e.type === "response.output_text.delta" ? e.delta : e.delta?.text ?? e.choices?.[0]?.delta?.content;
      if (delta === block) chunks++;
    }
    assert.equal(chunks, 32);
  } else body = await res.text();
  if (stream) assert.ok(body.includes(ends[index]), "Incomplete " + routes[index] + " stream");
  else JSON.parse(body);
  assert.ok(body.includes(id), "Wrong response for " + id);
  totals.ok++;
  return performance.now() - start;
}

const snapshot = () => gateway.admission.snapshot();
async function until(predicate) {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    if (performance.now() > deadline) assert.fail("Stalled: " + JSON.stringify(snapshot()));
    await delay(5);
  }
}
const idle = () => until(() => !running && !snapshot().active && !snapshot().queued && !snapshot().lockedSessions);

async function mixed(rounds) {
  const start = performance.now();
  const times = [];
  for (let r = 0; r < rounds; r++) times.push(...await batch(48, (i) => request("mix", i)));
  times.sort((a, b) => a - b);
  const percentile = (p) => Math.round(times[Math.ceil(p * times.length) - 1]);
  return { count: times.length, parallel: 48, rps: Math.round(times.length * 1000 / (performance.now() - start)),
    p50Ms: percentile(.50), p95Ms: percentile(.95), p99Ms: percentile(.99) };
}

async function exercise() {
  const mixedLoad = await mixed(10);
  await batch(6, (i) => request("large", i));
  await idle();

  gate = Promise.withResolvers();
  const leader = request("hotLeader", 0);
  await until(() => hot === 1);
  const followers = batch(18, (i) => request("hot", i));
  await until(() => snapshot().queued === 18);
  const other = await batch(11, (i) => request("other", i));
  assert.equal(snapshot().queued, 18);
  gate.resolve();
  await Promise.all([leader, followers]);
  assert.equal(peakHot, 1);
  await idle();

  gate = Promise.withResolvers();
  const held = batch(capacity, (i) => request("hold", i));
  await until(() => running === capacity);
  const controller = new AbortController();
  const canceled = assert.rejects(request("cancel", 2, { signal: controller.signal }), { name: "AbortError" });
  await until(() => snapshot().queued === 1);
  controller.abort();
  await canceled;
  await until(() => snapshot().queued === 0);
  totals.queueAbort++;
  const waiting = batch(queueSize, () => request("timeout", 2));
  await until(() => snapshot().queued === queueSize);
  await batch(12, () => request("full", 2));
  await waiting;
  gate.resolve();
  await held;
  await idle();

  await batch(12, (i) => request(i < 6 ? "slow" : "slowAbort", i, { stream: true }));
  await idle();
  assert.equal(aborted, totals.streamAbort);
  assert.ok(drains > 0, "SSE never exercised backpressure");
  const recovery = await mixed(1);
  await idle();
  assert.equal(peak, capacity);
  const { active, queued, lockedSessions } = snapshot();
  return { passed: true, upstream: "mock", routes, requests: serial, mixedLoad, recovery, totals,
    peak, peakHot, unrelatedMaxMs: Math.round(Math.max(...other)), queueSize, timeoutMs, drains,
    final: { active, queued, lockedSessions, running } };
}

const dir = await mkdtemp(join(tmpdir(), "q2a-stress-"));
let report;
try {
  gateway = createGatewayServer({
    config: loadConfigFromEnv({
      DATA_DIR: dir, GATEWAY_TOKEN: token, ENABLE_DASHBOARD: "false", AUTO_ENSURE_CODING_AGENT: "false",
      GLOBAL_MAX_CONCURRENT: String(capacity), MAX_QUEUED_REQUESTS: String(queueSize), QUEUE_WAIT_TIMEOUT_MS: String(timeoutMs),
    }),
    turnExecutor: mockTurn,
  });
  gateway.server.prependListener("request", (_, res) => res.on("drain", () => drains++));
  gateway.server.listen(0, "127.0.0.1");
  await once(gateway.server, "listening");
  base = "http://127.0.0.1:" + gateway.server.address().port + "/v1/";
  report = await exercise();
} finally {
  gate?.resolve();
  await gateway?.close();
  await rm(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(report));
