import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyAccountLimit, parseResetTime, retryAtFromUpstream } from "../src/core/limit-policy.js";
import { classifyUpstreamError, mapSdkError } from "../src/core/upstream-errors.js";
import { GatewayError } from "../src/core/types.js";

describe("Upstream limit classification", () => {
  it("distinguishes temporary usage windows from definite quota exhaustion", () => {
    assert.equal(classifyAccountLimit(new GatewayError("Usage limit reached", 429, "usage_limit_reached"))?.kind, "temporary");
    assert.equal(classifyAccountLimit(new GatewayError("Monthly quota exhausted", 402, "quota_exhausted"))?.kind, "quota");
    assert.equal(classifyAccountLimit(new GatewayError("Content filtered", 400, "content_filter")), undefined);
    assert.equal(classifyAccountLimit(new GatewayError("Credentials expired", 401)), undefined);
    assert.equal(classifyUpstreamError(new GatewayError("Usage limit reached", 429, "usage_limit_reached")).isQuotaErr, false);
    assert.equal(classifyUpstreamError(new GatewayError("Usage limit reached", 429, "usage_limit_reached")).isRateLimitErr, true);
    assert.equal(classifyUpstreamError(new GatewayError("Monthly quota exhausted", 402, "quota_exhausted")).isQuotaErr, true);
  });

  it("parses reset timestamps and Retry-After values while ignoring stale or ambiguous data", () => {
    const now = Date.parse("2026-11-25T00:00:00Z");
    const reset = now + 120_000;
    for (const value of [reset, reset / 1000, String(reset / 1000), new Date(reset).toISOString()]) {
      assert.equal(parseResetTime(value, now), reset);
    }
    assert.equal(retryAtFromUpstream({ retry_after: 120 }, now), reset);
    assert.equal(retryAtFromUpstream({ headers: { "retry-after": new Date(reset).toUTCString() } }, now), reset);
    assert.equal(retryAtFromUpstream({ details: { reset_at: reset / 1000 } }, now), reset);
    assert.equal(retryAtFromUpstream({ message: "Retry in 2 minutes." }, now), reset);
    for (const value of ["tomorrow", "12:00", now - 1_000, "invalid", Infinity]) assert.equal(parseResetTime(value, now), undefined);
  });

  it("preserves upstream reset metadata when mapping SDK errors", () => {
    const reset = Date.now() + 120_000;
    const mapped = mapSdkError(Object.assign(new Error("Rate limit reached"), { retry_after: 120 }));
    assert.ok(mapped.upstreamRetryAtMs);
    assert.ok(Math.abs(mapped.upstreamRetryAtMs! - reset) < 1_000);
    assert.equal(classifyAccountLimit(mapped)?.kind, "temporary");
  });
});
