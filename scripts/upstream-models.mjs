#!/usr/bin/env node
/**
 * Prints the AWS Quick upstream model catalog used by the admin console.
 *
 *   node scripts/upstream-models.mjs                 # cached pull, else the builtin snapshot
 *   node scripts/upstream-models.mjs --json          # raw payload
 *   QUICK_OAUTH_CREDENTIAL='oauth:{...}' \
 *     node scripts/upstream-models.mjs --refresh     # pull upstream, cache to <data-dir>
 *
 * Requires `npm run build` first. Never prints credential material, wsHost or outpost ids.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const servicePath = path.join(repoRoot, "dist", "src", "services", "upstream-model-catalog.js");
if (!existsSync(servicePath)) {
  console.error("dist/ is missing. Run `npm run build` first.");
  process.exit(1);
}

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const flagValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const dataDir = flagValue("--data-dir", process.env.DATA_DIR || path.join(repoRoot, "data"));
const credential = flagValue("--credential", process.env.QUICK_OAUTH_CREDENTIAL || "");
const asJson = hasFlag("--json");

const service = await import(pathToFileURL(servicePath).href);
let snapshot;
if (hasFlag("--refresh")) {
  if (!credential.trim()) {
    console.error("--refresh needs --credential or QUICK_OAUTH_CREDENTIAL (an `oauth:` credential).");
    process.exit(2);
  }
  const result = await service.refreshUpstreamModelCatalog({
    dataDir,
    keyPool: { allManagedKeys: () => [{ rawKey: credential.trim(), enabled: true }] },
  });
  snapshot = result.snapshot;
  if (snapshot.source !== "fetched") {
    console.error(`refresh fell back to the builtin catalog after ${result.attempts} attempt(s): ${result.error ?? "unknown error"}`);
  } else if (!result.cached) {
    console.error(`refresh succeeded but the cache was not written to ${dataDir}`);
  }
} else {
  snapshot = service.currentUpstreamModelSnapshot(dataDir);
}

const payload = service.toUpstreamModelPayload(snapshot);
if (asJson) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
} else {
  console.log(`source: ${payload.source}  fetchedAt: ${payload.fetchedAt}`);
  console.log(`${"id".padEnd(16)} ${"label".padEnd(34)} ${"context".padStart(9)}  upstream`);
  for (const model of payload.models) {
    const label = model.label.length > 34 ? `${model.label.slice(0, 31)}...` : model.label;
    const context = model.contextWindow ? model.contextWindow.toLocaleString("en-US") : "-";
    console.log(`${model.id.padEnd(16)} ${label.padEnd(34)} ${context.padStart(9)}  ${model.upstreamModel ?? "-"}`);
  }
}
