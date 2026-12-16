import priceData from "./model-prices.json" with { type: "json" };

interface TokenPrices {
  input_cost_per_token: number;
  output_cost_per_token: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  [key: string]: string | number | undefined;
}

interface PriceSnapshot {
  source: string;
  fetchedAt: string;
  models: Record<string, TokenPrices>;
}

export interface UsageTokenCounts {
  /** Ledger input count includes cache creation tokens. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
}

const snapshot = priceData as PriceSnapshot;
const cachedPrices = new Map<string, TokenPrices | null>();
const validCount = (n: number): number => Number.isFinite(n) && n > 0 ? n : 0;

function priceForModel(modelId: string): TokenPrices | undefined {
  // Drop a leading `[provider]` tag and any trailing option suffix (`[1m]`, `[thinking]`, `(high)`).
  const normalized = modelId
    .trim()
    .toLowerCase()
    .replace(/^\[[^\]]+\]/, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/\([^)]*\)$/, "")
    .trim();
  const cached = cachedPrices.get(normalized);
  if (cached !== undefined) return cached ?? undefined;

  const bare = normalized
    .replace(/^(?:bedrock\/mantle\/)?/, "")
    .replace(/^(?:us|eu|global|ap|ca)\./, "");
  const canonical = bare.startsWith("anthropic.") ? bare : `anthropic.${bare}`;
  const candidates = [
    normalized,
    `us.${canonical}`,
    canonical,
  ];
  for (const candidate of candidates) {
    const found = snapshot.models[candidate];
    if (found) {
      cachedPrices.set(normalized, found);
      return found;
    }
  }
  cachedPrices.set(normalized, null);
  return undefined;
}

function activeTier(prices: TokenPrices, promptTokens: number): string {
  const tiers = Object.keys(prices)
    .map((key) => /^input_cost_per_token_above_(\d+)(k|m)?_tokens$/.exec(key))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => {
      const scale = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
      return { threshold: Number(match[1]) * scale, suffix: `${match[1]}${match[2] || ""}` };
    })
    .filter((tier) => tier.threshold <= promptTokens)
    .sort((a, b) => b.threshold - a.threshold);
  return tiers[0]?.suffix ?? "";
}

function getPrice(prices: TokenPrices, base: string, tier: string): number | undefined {
  const tiered = tier ? prices[`${base}_above_${tier}_tokens`] : undefined;
  const value = tiered ?? prices[base];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function estimateUsageCostUsd(modelId: string | undefined, usage: UsageTokenCounts): number | undefined {
  if (!modelId) return undefined;
  const prices = priceForModel(modelId);
  if (!prices) return undefined;

  const input = validCount(usage.inputTokens);
  const cacheRead = validCount(usage.cacheReadTokens);
  const cacheWriteRaw = validCount(usage.cacheWriteTokens || 0);
  // Two upstream dialects: either `input_tokens` already covers cache writes (cacheWrite <= input),
  // or the three counters are disjoint (cacheWrite > input). Only the first needs the clamp.
  const cacheWrite = cacheWriteRaw > input ? cacheWriteRaw : Math.min(input, cacheWriteRaw);
  const uncachedInput = Math.max(0, input - Math.min(input, cacheWriteRaw));
  const output = validCount(usage.outputTokens);
  const promptTokens = input + cacheRead + (cacheWriteRaw > input ? cacheWriteRaw : 0);
  const tier = activeTier(prices, promptTokens);
  const inputRate = getPrice(prices, "input_cost_per_token", tier);
  const outputRate = getPrice(prices, "output_cost_per_token", tier);
  const cacheReadRate = getPrice(prices, "cache_read_input_token_cost", tier);
  const cacheWriteRate = getPrice(prices, "cache_creation_input_token_cost", tier);

  if (inputRate === undefined || outputRate === undefined) return undefined;
  if ((cacheRead > 0 && cacheReadRate === undefined) || (cacheWrite > 0 && cacheWriteRate === undefined)) return undefined;

  const usd = uncachedInput * inputRate + output * outputRate +
    cacheRead * (cacheReadRate || 0) + cacheWrite * (cacheWriteRate || 0);
  return Number.isFinite(usd) ? usd : undefined;
}

export function getPricingSnapshotInfo(): { source: string; fetchedAt: string } {
  return { source: snapshot.source, fetchedAt: snapshot.fetchedAt };
}
