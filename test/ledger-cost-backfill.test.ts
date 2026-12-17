import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  COST_BACKFILL_SUNSET_VERSION,
  UsageLedger,
  versionAtLeast,
  type LedgerCostBackfillState
} from "../src/services/usage-ledger.js";
import { waitForBackground } from "./wait-for-background.js";

const HOUR = 3_600_000;
const dirs: string[] = [];

function tempLedger(payload: unknown): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ledger-backfill-"));
  dirs.push(dir);
  const file = path.join(dir, "usage-ledger.json");
  writeFileSync(file, JSON.stringify(payload), "utf8");
  return file;
}

function legacyBucket(index: number, overrides: Record<string, unknown> = {}) {
  const hour = Math.floor(Date.now() / HOUR);
  return {
    hour,
    model: "claude-sonnet-5-5",
    key: "gk_default",
    ip: "127.0.0.1",
    account: `oauth:acct${index}`,
    requests: 2,
    errors: 0,
    inputTokens: 1000,
    cacheReadTokens: 500,
    outputTokens: 200,
    // Note the absence of estimatedCostUsd/pricedRequests: this is what a pre-price ledger looks like.
    ...overrides
  };
}

function readMarker(file: string): LedgerCostBackfillState | undefined {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { costBackfill?: LedgerCostBackfillState };
  return parsed.costBackfill;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("legacy ledger cost backfill", () => {
  it("compares release versions for the sunset gate", () => {
    assert.equal(versionAtLeast("0.1.42", COST_BACKFILL_SUNSET_VERSION), false);
    assert.equal(versionAtLeast(COST_BACKFILL_SUNSET_VERSION, COST_BACKFILL_SUNSET_VERSION), true);
    assert.equal(versionAtLeast("0.1.46", COST_BACKFILL_SUNSET_VERSION), true);
    assert.equal(versionAtLeast("0.2.0", COST_BACKFILL_SUNSET_VERSION), true);
  });

  it("prices every unpriced bucket in bounded batches and records the one-shot marker", async () => {
    const buckets = Array.from({ length: 1200 }, (_, i) => legacyBucket(i));
    const file = tempLedger({ v: 1, buckets, recent: [] });
    const ledger = new UsageLedger(file, true);

    assert.equal(ledger.pendingCostBackfillCount(), 1200);
    const progress: number[] = [];
    const backfill = ledger.runCostBackfill({
      version: "0.1.42",
      batchSize: 500,
      batchConcurrency: 100,
      idleMs: 1,
      onProgress: (s) => progress.push(s.batches)
    });
    const status = await waitForBackground(backfill, "ledger cost backfill");

    assert.equal(status.phase, "done");
    assert.equal(status.processed, 1200);
    assert.deepEqual(progress, [1, 2, 3], "batches are reported one at a time");
    assert.equal(ledger.pendingCostBackfillCount(), 0);
    assert.ok(status.pending === 0);

    const overview = ledger.overview("today");
    assert.ok(overview.totals.pricedRequests >= 1200);
    assert.ok(overview.totals.estimatedCostUsd > 0);
    for (const row of overview.byModel) {
      assert.ok(row.costUsd > 0, `model ${row.name} should be priced`);
    }

    const marker = readMarker(file);
    assert.ok(marker, "the completed marker is persisted");
    assert.equal(marker?.version, "0.1.42");
    assert.equal(marker?.processed, 1200);

    const reopened = new UsageLedger(file, true);
    assert.equal(reopened.pendingCostBackfillCount(), 0);
    assert.equal(reopened.costBackfillStatus().phase, "idle");
    const scheduled = reopened.startCostBackfill({ version: "0.1.42", initialDelayMs: 0 });
    assert.equal(scheduled.phase, "done", "a ledger that already ran the backfill never re-runs it");
  });

  it("leaves rows whose model has no published price pending instead of inventing a number", async () => {
    const file = tempLedger({
      v: 1,
      buckets: [
        legacyBucket(1),
        legacyBucket(2, { model: "mystery-model-9", requests: 1, inputTokens: 900, cacheReadTokens: 0, outputTokens: 10 })
      ],
      recent: []
    });
    const ledger = new UsageLedger(file, true);
    const status = await ledger.runCostBackfill({ version: "0.1.42", batchSize: 10, batchConcurrency: 4, idleMs: 0 });

    assert.equal(status.processed, 1);
    assert.equal(status.phase, "done");
    assert.equal(ledger.pendingCostBackfillCount(), 1, "unpriced models stay visibly missing");
    const byModel = ledger.overview("today").byModel;
    const mystery = byModel.find((m) => m.name === "mystery-model-9");
    assert.ok(mystery, "the unpriced row still shows up in the overview");
    assert.equal(mystery?.costUsd, 0);
    assert.equal(mystery?.pricedRequests, 0);
  });

  it("disables itself from the sunset version and keeps serving whatever is already stored", async () => {
    const file = tempLedger({ v: 1, buckets: [legacyBucket(1), legacyBucket(2)], recent: [] });
    const ledger = new UsageLedger(file, true);
    const status = ledger.startCostBackfill({ version: COST_BACKFILL_SUNSET_VERSION, initialDelayMs: 0 });
    assert.equal(status.phase, "disabled");
    assert.equal(ledger.pendingCostBackfillCount(), 2);
    assert.equal(readMarker(file), undefined, "a sunset release writes no marker");
    // Data still renders, cost just stays blank until a newer release rewrites it.
    const overview = ledger.overview("today");
    assert.equal(overview.totals.requests, 4);
    assert.equal(overview.totals.pricedRequests, 0);
  });

  it("counts cache-write tokens recorded by this release", async () => {
    const file = tempLedger({ v: 1, buckets: [], recent: [] });
    const ledger = new UsageLedger(file, true);
    const hour = Math.floor(Date.now() / HOUR);
    ledger.record({
      at: Date.now(),
      model: "claude-sonnet-5-5",
      routedModel: "claude-sonnet-5-5",
      pricingModel: "us.anthropic.claude-sonnet-5-5",
      key: "gk_default",
      ip: "127.0.0.1",
      account: "oauth:acct1",
      ok: true,
      status: 200,
      durationMs: 1200,
      protocol: "anthropic-messages",
      stream: true,
      inputTokens: 4,
      cacheReadTokens: 32910,
      cacheWriteTokens: 53459,
      outputTokens: 11
    });
    await ledger.flushAsync();
    const persisted = JSON.parse(readFileSync(file, "utf8")) as { buckets: Array<{ hour: number; cacheWriteTokens?: number }> };
    const row = persisted.buckets.find((b) => b.hour === hour);
    assert.ok(row, "the bucket for this hour exists");
    assert.equal(row?.cacheWriteTokens, 53459);
  });
});
