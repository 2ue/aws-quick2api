import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LimitQuotaProbe } from "../src/services/limit-quota-probe.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import type { QuickPlanQuotaView } from "../src/services/quota-service.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function quota(remaining: number): QuickPlanQuotaView {
  return { membershipType: "test", sessionPool: { usedPercent: 100 - remaining, remainingPercent: remaining },
    premiumApiPool: { usedPercent: 20, remainingPercent: 80 },
    overallIncludedPlan: { usedPercent: 20, remainingPercent: 80, allowanceUsd: null },
    onDemandSpend: { enabled: false, usedUsd: 0, limitUsd: null, remainingUsd: null } };
}

describe("Limit-triggered quota diagnostics", () => {
  it("coalesces concurrent probes and updates account quota once", async () => {
    const pool = new UpstreamKeyPool(loadConfigFromEnv({ QUICK_TOKENS: "limited" }));
    const response = deferred<QuickPlanQuotaView>();
    let calls = 0;
    const probe = new LimitQuotaProbe(pool, { fetcher: async () => { calls++; return response.promise; } });
    try {
      const requests = Array.from({ length: 100 }, () => probe.trigger("limited"));
      assert.equal(probe.snapshot().active, 1);
      assert.equal(probe.snapshot().coalesced, 99);
      response.resolve(quota(65));
      await Promise.all(requests);
      assert.equal(calls, 1);
      assert.equal(pool.statusSnapshot()[0]!.quota!.sessionPool.remainingPercent, 65);
      await probe.trigger("limited");
      assert.equal(probe.snapshot().throttled, 1);
    } finally { probe.close(); pool.dispose(); }
  });

  it("bounds the global queue without consuming inference leases", async () => {
    const keys = Array.from({ length: 20 }, (_, i) => `account-${i}`);
    const pool = new UpstreamKeyPool(loadConfigFromEnv({ QUICK_TOKENS: keys.join(",") }));
    const response = deferred<QuickPlanQuotaView>();
    let active = 0;
    let peak = 0;
    const probe = new LimitQuotaProbe(pool, { maxQueued: 3, fetcher: async () => {
      active++; peak = Math.max(peak, active);
      try { return await response.promise; } finally { active--; }
    } });
    try {
      const requests = keys.map((key) => probe.trigger(key));
      assert.equal(probe.snapshot().active, 2);
      assert.equal(probe.snapshot().queued, 3);
      assert.equal(probe.snapshot().dropped, 15);
      const lease = pool.leaseKey(); lease.release();
      response.resolve(quota(70));
      await Promise.all(requests);
      assert.equal(peak, 2);
      assert.equal(probe.snapshot().completed, 5);
    } finally { probe.close(); pool.dispose(); }
  });

  it("aborts on close and ignores late quota data", async () => {
    const pool = new UpstreamKeyPool(loadConfigFromEnv({ QUICK_TOKENS: "slow" }));
    const response = deferred<QuickPlanQuotaView>();
    let signal: AbortSignal | undefined;
    const probe = new LimitQuotaProbe(pool, { fetcher: async (_key, value) => { signal = value; return response.promise; } });
    const request = probe.trigger("slow");
    probe.close();
    await request;
    assert.equal(signal?.aborted, true);
    response.resolve(quota(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pool.statusSnapshot()[0]!.quota, undefined);
    pool.dispose();
  });
});
