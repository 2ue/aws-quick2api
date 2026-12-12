import { maskSecretKey } from "../core/key-pool.js";
import type { TurnTokenMetrics } from "../core/types.js";

export type ExecutionModeTag = "incognito" | "cloud" | "fresh" | "warm_incremental" | "parked_tool_resume";

export interface BucketCounters {
  requests: number;
  freshRuns: number;
  warmIncrementalHits: number;
  parkedToolResumes: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

function emptyCounters(): BucketCounters {
  return {
    requests: 0,
    freshRuns: 0,
    warmIncrementalHits: 0,
    parkedToolResumes: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0
  };
}

function addInto(target: BucketCounters, mode: ExecutionModeTag, metrics: TurnTokenMetrics): void {
  target.requests += 1;
  if (mode === "fresh" || mode === "incognito" || mode === "cloud") target.freshRuns += 1;
  else if (mode === "warm_incremental") target.warmIncrementalHits += 1;
  else if (mode === "parked_tool_resume") target.parkedToolResumes += 1;

  target.inputTokens += metrics.inputTokens;
  target.cacheReadTokens += metrics.cacheReadTokens;
  target.cacheWriteTokens += metrics.cacheWriteTokens;
  target.outputTokens += metrics.outputTokens;
  target.reasoningTokens += metrics.reasoningTokens ?? 0;
}

const MAX_ACCOUNT_ENTRIES = 1024;
const MAX_MODEL_ENTRIES = 256;

/**
 * Derives a stable, secret-free account key for UsageTracker aggregation.
 * For `oauth:<base64url>` credentials, extracts the immutable `clientId` (falling back to
 * `accountId` / `email`) so rotating single-use refresh tokens never leak unbounded cardinality
 * in `byAccountKey` (unlike `maskSecretKey`, whose trailing 4 chars change on every refresh).
 */
export function stableUsageAccountKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.startsWith("oauth:")) {
    try {
      const json = Buffer.from(trimmed.slice(6), "base64url").toString("utf8");
      const obj = JSON.parse(json) as { clientId?: unknown; accountId?: unknown; email?: unknown };
      if (typeof obj.clientId === "string" && obj.clientId.trim()) {
        return `oauth:${obj.clientId.trim().slice(0, 12)}`;
      }
      if (typeof obj.accountId === "string" && obj.accountId.trim()) {
        return `oauth:${obj.accountId.trim().slice(0, 16)}`;
      }
      if (typeof obj.email === "string" && obj.email.trim()) {
        return `oauth:${obj.email.trim().slice(0, 32)}`;
      }
    } catch {
      // Fall back to maskSecretKey if base64url/JSON decode fails
    }
  }
  return maskSecretKey(apiKey);
}

function upsertBoundedBucket(
  map: Map<string, BucketCounters>,
  key: string,
  maxEntries: number,
  mode: ExecutionModeTag,
  metrics: TurnTokenMetrics,
): void {
  const existing = map.get(key);
  if (existing) {
    map.delete(key);
    addInto(existing, mode, metrics);
    map.set(key, existing);
    return;
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const bucket = emptyCounters();
  addInto(bucket, mode, metrics);
  map.set(key, bucket);
}

/**
 * Real-time gateway usage & Prompt Cache hit-rate ledger (`GET /v1/usage`).
 * Works out-of-the-box with zero extra cookies.
 */
export class UsageTracker {
  private readonly startedAt = new Date().toISOString();
  private readonly totals = emptyCounters();
  private readonly byModel = new Map<string, BucketCounters>();
  private readonly byAccountKey = new Map<string, BucketCounters>();

  recordTurn(params: {
    apiKey: string;
    modelId: string;
    mode: ExecutionModeTag;
    metrics: TurnTokenMetrics;
  }): void {
    addInto(this.totals, params.mode, params.metrics);
    upsertBoundedBucket(this.byModel, params.modelId, MAX_MODEL_ENTRIES, params.mode, params.metrics);
    const accountKey = stableUsageAccountKey(params.apiKey);
    upsertBoundedBucket(this.byAccountKey, accountKey, MAX_ACCOUNT_ENTRIES, params.mode, params.metrics);
  }

  snapshot() {
    const totalPrompt = this.totals.inputTokens + this.totals.cacheReadTokens + this.totals.cacheWriteTokens;
    const cacheHitRatePercent = totalPrompt > 0
      ? Number(((this.totals.cacheReadTokens / totalPrompt) * 100).toFixed(2))
      : 0;

    return {
      startedAt: this.startedAt,
      uptimeSeconds: Math.floor(process.uptime()),
      cacheHitRatePercent,
      totals: { ...this.totals },
      byModel: Object.fromEntries(this.byModel.entries()),
      byAccount: Object.fromEntries(this.byAccountKey.entries())
    };
  }
}
