import assert from "node:assert/strict";
import type http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { estimateUsageCostUsd } from "../src/services/model-pricing.js";
import { UsageLedger, type LedgerRecord } from "../src/services/usage-ledger.js";
import { AdminAuthManager } from "../src/web/admin-auth.js";
import { tryHandleWebAdminRoute, type WebAdminContext } from "../src/web/admin-routes.js";
import { tryHandleAdminUsageCostRoutes } from "../src/web/admin/usage-cost-routes.js";

const HOUR = 3_600_000;
const COUNTS = { inputTokens: 100_000, cacheReadTokens: 20_000, cacheWriteTokens: 5_000, outputTokens: 10_000 };
const DAY = 24 * HOUR;

function record(overrides: Partial<LedgerRecord> & Pick<LedgerRecord, "at" | "model" | "account">): LedgerRecord {
  return {
    key: "key-a",
    ip: "127.0.0.1",
    ok: true,
    status: 200,
    durationMs: 100,
    protocol: "anthropic",
    stream: true,
    ...COUNTS,
    ...overrides,
  };
}

describe("usage ledger account cost view", () => {
  it("aggregates spend by account and model, folds missing accounts into unknown, and honours ranges", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-usage-cost-"));
    const file = path.join(dir, "usage-ledger.json");
    try {
      const ledger = new UsageLedger(file, false);
      const now = Date.now();
      ledger.record(record({ at: now, model: "claude-opus-5-5", routingTier: "quick-smart", account: "account-a", routedModel: "us.anthropic.claude-opus-5-5" }));
      ledger.record(record({ at: now, model: "claude-opus-5-5", routingTier: "quick-opus55", account: "account-a", routedModel: "us.anthropic.claude-opus-5-5" }));
      ledger.record(record({ at: now, model: "claude-sonnet-5-5", routingTier: "quick-balanced", account: "account-b" }));
      ledger.record(record({ at: now, model: "unknown-provider.model", account: "" }));
      ledger.record(record({ at: now, model: "unknown-provider.model", account: "-" }));
      ledger.record(record({ at: now - 3 * DAY, model: "claude-opus-5-5", account: "account-a", routedModel: "us.anthropic.claude-opus-5-5" }));

      const opusCost = estimateUsageCostUsd("claude-opus-5-5", COUNTS);
      const sonnetCost = estimateUsageCostUsd("claude-sonnet-5-5", COUNTS);
      assert.ok(opusCost !== undefined && opusCost > 0, "opus must be priced");
      assert.ok(sonnetCost !== undefined && sonnetCost > 0, "sonnet must be priced");

      const today = ledger.costBreakdown("today");
      assert.equal(today.range, "today");
      assert.equal(today.totals.requests, 5);
      assert.ok(Math.abs(today.totals.costUsd - (2 * opusCost + sonnetCost)) < 1e-9);

      const accountA = today.byAccount.find((row) => row.account === "account-a");
      assert.deepEqual(accountA, {
        account: "account-a",
        costUsd: Math.round(2 * opusCost * 1e6) / 1e6,
        requests: 2,
        pricedRequests: 2,
      });
      assert.deepEqual(today.byAccount.find((row) => row.account === "account-b"), {
        account: "account-b",
        costUsd: Math.round(sonnetCost * 1e6) / 1e6,
        requests: 1,
        pricedRequests: 1,
      });
      assert.deepEqual(today.byAccount.find((row) => row.account === "unknown"), {
        account: "unknown",
        costUsd: 0,
        requests: 2,
        pricedRequests: 0,
      });
      assert.deepEqual(today.byAccount.map((row) => row.account), ["account-a", "account-b", "unknown"]);

      const opusModel = today.byModel.find((row) => row.model === "claude-opus-5-5");
      assert.deepEqual(opusModel, {
        model: "claude-opus-5-5",
        costUsd: Math.round(2 * opusCost * 1e6) / 1e6,
        requests: 2,
        pricedRequests: 2,
      });
      assert.equal(today.byModel.some((row) => row.model.includes("anthropic.")), false, "byModel must not expose routed upstream ids");
      const tiers = ledger.overview("today").byRoutingTier;
      assert.deepEqual(new Set(tiers.map((row) => row.name)), new Set(["quick-opus55", "quick-smart", "quick-balanced"]));
      assert.equal(tiers.find((row) => row.name === "quick-opus55")?.requests, 1);

      const sevenDays = ledger.costBreakdown("7d");
      assert.equal(sevenDays.totals.requests, 6);
      assert.equal(sevenDays.byAccount.find((row) => row.account === "account-a")?.requests, 3);
      assert.ok(Math.abs(sevenDays.totals.costUsd - (3 * opusCost + sonnetCost)) < 1e-9);

      const thirtyDays = ledger.costBreakdown("30d");
      assert.equal(thirtyDays.totals.requests, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rebuilds the same account costs after flush and reload", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-usage-cost-reload-"));
    const file = path.join(dir, "usage-ledger.json");
    try {
      const now = Date.now();
      const ledger = new UsageLedger(file, false);
      ledger.record(record({ at: now, model: "claude-opus-5-5", routingTier: "quick-opus55", account: "account-a", routedModel: "us.anthropic.claude-opus-5-5" }));
      ledger.record(record({ at: now, model: "claude-sonnet-5-5", account: "account-b" }));
      ledger.record(record({ at: now, model: "unknown-provider.model", account: "" }));
      const before = ledger.costBreakdown("today");
      const routeTiersBefore = ledger.overview("today").byRoutingTier;
      ledger.flush();

      const restoredLedger = new UsageLedger(file, false);
      const restored = restoredLedger.costBreakdown("today");
      assert.deepEqual(restored, before);
      assert.deepEqual(restoredLedger.overview("today").byRoutingTier, routeTiersBefore);
      assert.ok(restored.totals.costUsd > 0);
      assert.equal(restored.byAccount.find((row) => row.account === "unknown")?.requests, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prices legacy persisted buckets that predate stored estimates via the async backfill", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "q2a-usage-cost-legacy-"));
    const file = path.join(dir, "usage-ledger.json");
    try {
      const hour = Math.floor(Date.now() / HOUR);
      writeFileSync(file, JSON.stringify({
        v: 1,
        buckets: [{
          hour,
          model: "claude-sonnet-5-5",
          key: "legacy-key",
          ip: "-",
          account: "legacy-account",
          requests: 2,
          errors: 0,
          inputTokens: 100_000,
          cacheReadTokens: 20_000,
          outputTokens: 10_000,
        }],
        recent: [],
      }));

      const ledger = new UsageLedger(file, false);
      // Load never blocks on pricing: the row renders with a blank cost and stays pending.
      const before = ledger.costBreakdown("today");
      assert.equal(before.totals.requests, 2);
      assert.equal(ledger.pendingCostBackfillCount(), 1);
      assert.deepEqual(before.byAccount, [{
        account: "legacy-account",
        costUsd: 0,
        requests: 2,
        pricedRequests: 0,
      }]);

      await ledger.runCostBackfill({ version: "0.1.42", batchSize: 100, batchConcurrency: 10, idleMs: 0 });

      const cost = ledger.costBreakdown("today");
      const expected = estimateUsageCostUsd("claude-sonnet-5-5", {
        inputTokens: 100_000,
        cacheReadTokens: 20_000,
        outputTokens: 10_000,
      });
      assert.ok(expected !== undefined && expected > 0);
      assert.equal(cost.totals.requests, 2);
      assert.deepEqual(cost.byAccount, [{
        account: "legacy-account",
        costUsd: Math.round(expected * 1e6) / 1e6,
        requests: 2,
        pricedRequests: 2,
      }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps overview model costs on the client model and prices recent rows", () => {
    const ledger = new UsageLedger(undefined, false);
    ledger.record(record({ at: Date.now(), model: "claude-opus-5-5", account: "account-a", routedModel: "us.anthropic.claude-opus-5-5" }));
    const overview = ledger.overview("today");
    const modelRow = overview.byModel.find((row) => row.name === "claude-opus-5-5");
    assert.ok(modelRow, "overview byModel must keep the client-requested model id");
    assert.ok(modelRow.estimatedCostUsd > 0);
    assert.equal(modelRow.costUsd, Math.round(modelRow.estimatedCostUsd * 1e6) / 1e6);
    assert.equal(overview.byModel.some((row) => row.name.includes("anthropic.")), false, "byModel must not use routedModel");
    const accountRow = overview.byAccount.find((row) => row.name === "account-a");
    assert.equal(accountRow?.requests, 1);
    assert.equal(accountRow?.pricedRequests, 1);
    assert.ok((accountRow?.estimatedCostUsd ?? 0) > 0);
    assert.equal(accountRow?.costUsd, Math.round((accountRow?.estimatedCostUsd ?? 0) * 1e6) / 1e6);
    assert.ok((overview.recent[0]?.estimatedCostUsd ?? 0) > 0);
  });
});

describe("GET /v1/admin/usage/cost", () => {
  function harness(ledger: UsageLedger) {
    let captured: { status: number; payload: any } | undefined;
    const ctx = {
      usageLedger: ledger,
      sendJson: (_res: http.ServerResponse, status: number, payload: unknown) => {
        captured = { status, payload };
      },
    } as unknown as WebAdminContext;
    return { ctx, get: () => captured };
  }

  it("serves the cost contract and defaults unknown ranges to today", async () => {
    const ledger = new UsageLedger(undefined, false);
    ledger.record(record({ at: Date.now(), model: "claude-opus-5-5", account: "account-a" }));
    const { ctx, get } = harness(ledger);
    const handled = await tryHandleAdminUsageCostRoutes(
      { method: "GET", url: "/v1/admin/usage/cost?range=7d", headers: {} } as http.IncomingMessage,
      {} as http.ServerResponse,
      "/v1/admin/usage/cost",
      ctx
    );
    assert.equal(handled, true);
    assert.equal(get()?.status, 200);
    assert.equal(get()?.payload.range, "7d");
    assert.equal(get()?.payload.totals.requests, 1);
    assert.deepEqual(Object.keys(get()?.payload).sort(), ["byAccount", "byModel", "range", "totals"]);

    await tryHandleAdminUsageCostRoutes(
      { method: "GET", url: "/v1/admin/usage/cost?range=bogus", headers: {} } as http.IncomingMessage,
      {} as http.ServerResponse,
      "/v1/admin/usage/cost",
      ctx
    );
    assert.equal(get()?.payload.range, "today");

    assert.equal(await tryHandleAdminUsageCostRoutes(
      { method: "POST", url: "/v1/admin/usage/cost", headers: {} } as http.IncomingMessage,
      {} as http.ServerResponse,
      "/v1/admin/usage/cost",
      ctx
    ), false);
  });

  it("is wired into the admin router behind admin auth", async () => {
    const ledger = new UsageLedger(undefined, false);
    ledger.record(record({ at: Date.now(), model: "claude-sonnet-5-5", account: "account-wired" }));
    let captured: { status: number; payload: any } | undefined;
    const adminAuth = new AdminAuthManager({ adminPassword: "test-admin", trustProxy: "loopback" });
    const ctx = {
      config: { dashboardPath: "/dashboard", trustProxy: "loopback" },
      adminAuth,
      usageLedger: ledger,
      extractClientCredential: (req: http.IncomingMessage) => req.headers.authorization?.slice(7) || "",
      sendJson: (_res: http.ServerResponse, status: number, payload: unknown) => {
        captured = { status, payload };
      },
    } as unknown as WebAdminContext;
    const req = {
      method: "GET",
      url: "/v1/admin/usage/cost?range=today",
      headers: { authorization: "Bearer test-admin" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage;
    const handled = await tryHandleWebAdminRoute(
      req,
      {} as http.ServerResponse,
      "/v1/admin/usage/cost",
      new AbortController().signal,
      ctx
    );
    assert.equal(handled, true);
    assert.equal(captured?.status, 200);
    assert.equal(captured?.payload.range, "today");
    assert.equal(captured?.payload.byAccount[0].account, "account-wired");
  });
});
