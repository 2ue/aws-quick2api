import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { estimateUsageCostUsd, getPricingSnapshotInfo } from "../src/services/model-pricing.js";
import { UsageLedger } from "../src/services/usage-ledger.js";

describe("published model price estimates", () => {
  it("uses regional Bedrock rates and separately prices uncached, cached, cache-write and output tokens", () => {
    const cost = estimateUsageCostUsd("us.anthropic.claude-opus-5-5", {
      inputTokens: 100_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 5_000,
      outputTokens: 10_000,
    });
    assert.ok(Math.abs((cost || 0) - 0.6699) < 1e-12);
    assert.match(getPricingSnapshotInfo().source, /raw\.githubusercontent\.com\/BerriAI\/litellm/);
    assert.ok(Number.isFinite(Date.parse(getPricingSnapshotInfo().fetchedAt)));
  });

  it("applies the published long-context tier and leaves unknown routed models unpriced", () => {
    const longContext = estimateUsageCostUsd("us.anthropic.claude-haiku-5-5", {
      inputTokens: 110_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 10_000,
      outputTokens: 1_000,
    });
    assert.ok(Math.abs((longContext || 0) - 0.064625) < 1e-12);
    assert.equal(estimateUsageCostUsd("quick-smart", {
      inputTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 10,
    }), undefined);
  });

  it("aggregates estimates by range and routed model and reloads saved amounts", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-model-pricing-"));
    const file = path.join(dir, "usage-ledger.json");
    try {
      const ledger = new UsageLedger(file, false);
      const base = {
        at: Date.now(), model: "quick-smart", key: "key-a", ip: "127.0.0.1", account: "account-a",
        ok: true, status: 200, durationMs: 100, protocol: "anthropic", stream: true,
        inputTokens: 100_000, cacheReadTokens: 20_000, cacheWriteTokens: 5_000, outputTokens: 10_000,
      };
      ledger.record({ ...base, routedModel: "us.anthropic.claude-opus-5-5" });
      ledger.record({ ...base, routedModel: "us.anthropic.claude-opus-5-5" });
      ledger.record({ ...base, routedModel: "unknown-provider.model" });

      const overview = ledger.overview("today");
      assert.equal(overview.totals.requests, 3);
      assert.equal(overview.totals.pricedRequests, 2);
      assert.ok(Math.abs(overview.totals.estimatedCostUsd - 1.3398) < 1e-12);
      assert.ok(Math.abs((overview.byRoutedModel.find((row) => row.name === "claude-opus-5-5")?.estimatedCostUsd || 0) - 1.3398) < 1e-12);
      assert.ok(Math.abs((overview.recent[1]?.estimatedCostUsd || 0) - 0.6699) < 1e-12);

      ledger.flush();
      const restored = new UsageLedger(file, false).overview("today");
      assert.ok(Math.abs(restored.totals.estimatedCostUsd - 1.3398) < 1e-12);
      assert.equal(restored.totals.pricedRequests, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prices lane-routed quick-* models through their canonical claude-* id", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-quick-pricing-"));
    const file = path.join(dir, "usage-ledger.json");
    try {
      const counts = {
        inputTokens: 100_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 5_000,
        outputTokens: 10_000,
      };
      const ledger = new UsageLedger(file, false);
      ledger.record({
        at: Date.now(),
        model: "quick-balanced",
        key: "key-quick",
        ip: "127.0.0.1",
        account: "account-quick",
        ok: true,
        status: 200,
        durationMs: 100,
        protocol: "anthropic",
        stream: true,
        ...counts,
      });
      const expected = estimateUsageCostUsd("us.anthropic.claude-sonnet-5-5", counts);
      assert.ok(expected !== undefined && expected > 0, "canonical sonnet price must resolve");
      const overview = ledger.overview("today");
      assert.equal(overview.totals.pricedRequests, 1, "quick-* model must be priced, not skipped");
      assert.ok(Math.abs(overview.totals.estimatedCostUsd - expected) < 1e-12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
