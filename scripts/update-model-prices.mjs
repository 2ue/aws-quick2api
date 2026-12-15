import { writeFile } from "node:fs/promises";

const SOURCE_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const DESTINATION = new URL("../src/services/model-prices.json", import.meta.url);
const PRICE_BASES = [
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
];

const response = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`LiteLLM pricing fetch failed: HTTP ${response.status}`);
const source = await response.json();
const models = {};
for (const [id, entry] of Object.entries(source)) {
  if (!/^(?:(?:us|eu|global|ap|ca)\.)?anthropic\.claude-/i.test(id)) continue;
  if (!entry || typeof entry !== "object" || !String(entry.litellm_provider || "").startsWith("bedrock")) continue;
  if (!Number.isFinite(entry.input_cost_per_token) || !Number.isFinite(entry.output_cost_per_token)) continue;
  const prices = Object.fromEntries(Object.entries(entry).filter(([key]) =>
    key === "source" || PRICE_BASES.some((base) => key === base || key.startsWith(`${base}_above_`))));
  models[id] = prices;
}
if (!Object.keys(models).length) throw new Error("LiteLLM pricing JSON contained no matching AWS Bedrock Claude models.");

const output = {
  source: SOURCE_URL,
  fetchedAt: new Date().toISOString(),
  models,
};
await writeFile(DESTINATION, `${JSON.stringify(output, null, 2)}\n`);
process.stdout.write(`Updated ${Object.keys(models).length} AWS Bedrock Claude prices from LiteLLM.\n`);
