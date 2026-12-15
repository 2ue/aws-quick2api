import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveModelSelection } from "../src/services/model-catalog.js";
import { ModelAccessController } from "../src/services/model-access.js";
import { RequestAdmission } from "../src/core/request-admission.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { loadConfigFromEnv } from "../src/core/config.js";

describe("Main-branch model routing and access", () => {
  it("resolves supported aliases and effort parameters through the shared catalog", () => {
    const base = resolveModelSelection("quick-smart");
    const low = resolveModelSelection("quick-smart[effort=low]");
    const alias = resolveModelSelection("claude-opus-5-5-high");
    assert.equal(base.canonicalId, "quick-smart");
    assert.equal(low.selection.thinkingEffort, "low");
    assert.equal(alias.canonicalId, "quick-smart");
    assert.equal(alias.selection.thinkingEffort, "high");
    assert.throws(() => resolveModelSelection("unknown-model-name"));
  });

  it("uses canonical model identity for model access checks", () => {
    const access = new ModelAccessController({ disabledModels: ["quick-smart"], envFilePath: undefined });
    assert.throws(() => access.assertModelAllowed("claude-opus-5-5-high"));
    assert.doesNotThrow(() => access.assertModelAllowed("quick-balanced"));
  });
});

describe("Bounded request admission", () => {
  it("enforces global, client, and session limits while allowing unrelated sessions", async () => {
    const admission = new RequestAdmission({ maxConcurrent: 2, maxQueued: 3, waitTimeoutMs: 1_000 });
    const first = await admission.acquire({ clientKey: "one", clientLimit: 1, sessionKey: "a" });
    let admitted = false;
    const queued = admission.acquire({ clientKey: "one", clientLimit: 1, sessionKey: "b" }).then((release) => { admitted = true; return release; });
    const unrelated = await admission.acquire({ clientKey: "two", clientLimit: 1, sessionKey: "c" });
    assert.equal(admission.snapshot().active, 2);
    first();
    const second = await queued;
    assert.equal(admitted, true);
    second(); unrelated();
    assert.equal(admission.snapshot().active, 0);
    admission.close();
  });

  it("removes canceled and timed-out waiters", async () => {
    const admission = new RequestAdmission({ maxConcurrent: 1, maxQueued: 1, waitTimeoutMs: 25 });
    const release = await admission.acquire({ clientKey: "a", clientLimit: 0 });
    const controller = new AbortController();
    const canceled = admission.acquire({ clientKey: "b", clientLimit: 0, signal: controller.signal });
    const rejection = assert.rejects(canceled, /canceled/);
    controller.abort();
    await rejection;
    await assert.rejects(admission.acquire({ clientKey: "d", clientLimit: 0 }), /Timed out/);
    release();
    assert.equal(admission.snapshot().queued, 0);
    admission.close();
  });
});

describe("Account pool scheduling", () => {
  it("routes around a cooling account and recovers the slot after lease release", () => {
    const pool = new UpstreamKeyPool(loadConfigFromEnv({ QUICK_TOKENS: "limited,healthy", LB_STRATEGY: "round-robin" }));
    try {
      pool.reportRateLimit("limited", 60_000);
      const lease = pool.leaseKey();
      assert.equal(lease.apiKey, "healthy");
      lease.release();
      assert.equal(pool.statusSnapshot().find((slot) => slot.maskedKey.includes("limited"))?.activeInflight ?? 0, 0);
      assert.ok(pool.statusSnapshot().some((slot) => slot.cooldownRemainingMs > 0));
    } finally { pool.dispose(); }
  });
});
