import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fetchOAuthAccountSettings, type QuickModelSlotInfo } from "../aws-quick/oauth-qbs.js";
import { parseQuickCredential } from "../aws-quick/outpost-singleton.js";
import { AWS_QUICK_MODELS, contextWindowForModel } from "./model-catalog.js";
import { BUILTIN_MODEL_CONFIG } from "./model-config.js";
import priceData from "./model-prices.json" with { type: "json" };

/**
 * Admin-only catalog of the models the AWS Quick upstream actually serves.
 *
 * Two sources, in priority order:
 * 1. `fetched` — a live `get_settings` probe (`api/ws-rpc`) over an OAuth PKCE credential; cached in
 *    `<dataDir>/upstream-models.json` so the console survives upstream outages.
 * 2. `builtin` — a static snapshot distilled from `model-config.ts` / `model-catalog.ts`, validated
 *    against `model-prices.json`. Used as the fallback when no credential or probe succeeds.
 *
 * Ids stay in the internal `quick-*` space: this module only feeds the admin console, never a
 * client-facing route, and never returns `wsHost`, `region`, `outpostId` or `slotId`.
 */

export const UPSTREAM_MODEL_CACHE_FILE = "upstream-models.json";

/** Hard cap for the on-disk cache; anything bigger is treated as corrupt. */
const MAX_CACHE_BYTES = 256 * 1024;
const MAX_LABEL_LENGTH = 80;

const UPSTREAM_MODEL_ID_RE = /^quick-[a-z0-9][a-z0-9-]{0,39}$/;

/** Upstream agent modes that map onto a routable `quick-*` id (advanced is a mode flag, not a model). */
const MODE_TO_QUICK_ID: Readonly<Record<string, string>> = {
  fast: "quick-fast",
  balanced: "quick-balanced",
  smart: "quick-smart",
};

export interface UpstreamModelEntry {
  /** Internal upstream route id (`quick-*`). Never sent to client-facing endpoints. */
  id: string;
  label: string;
  contextWindow?: number;
  /** Canonical Bedrock model id the slot resolves to (admin-only, sourced from `observed`). */
  upstreamModel?: string;
  /** True when `model-prices.json` publishes rates for `upstreamModel`. */
  priced?: boolean;
}

export interface UpstreamModelCatalogSnapshot {
  models: UpstreamModelEntry[];
  source: "fetched" | "builtin";
  fetchedAt: string;
}

export interface UpstreamModelPayload {
  models: Array<{
    id: string;
    label: string;
    contextWindow?: number;
    upstreamModel?: string;
    priced?: boolean;
    /** measured = seen in real `turn_usage`; catalog = hand-maintained fallback. */
    observedSource?: "measured" | "catalog";
    observedRequests?: number;
    observedAt?: string;
  }>;
  source: "fetched" | "builtin";
  fetchedAt: string;
}

export interface UpstreamModelSlotFetcherInput {
  credential: string;
  proxyUrl?: string;
  signal?: AbortSignal;
}

/** Injectable upstream probe so tests never touch the network. */
export type UpstreamModelSlotFetcher = (
  input: UpstreamModelSlotFetcherInput,
) => Promise<QuickModelSlotInfo[]>;

export interface UpstreamCredentialPool {
  allManagedKeys(): Array<{ rawKey: string; enabled: boolean; proxyUrl?: string }>;
}

export interface RefreshUpstreamModelOptions {
  keyPool?: UpstreamCredentialPool;
  dataDir?: string;
  fetcher?: UpstreamModelSlotFetcher;
  /** Credentials tried before falling back to the builtin snapshot. Default 3. */
  maxCredentials?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface RefreshUpstreamModelResult {
  snapshot: UpstreamModelCatalogSnapshot;
  /** True when the snapshot was written to `<dataDir>/upstream-models.json`. */
  cached: boolean;
  /** Credentials probed, including failing ones. */
  attempts: number;
  /** Server-side diagnostics only; never part of the HTTP payload. */
  error?: string;
}

const PRICE_MODELS = (priceData as { models?: Record<string, unknown> }).models ?? {};

/** Builtin snapshot epoch: the release the hand-maintained catalog was verified against. */
export const BUILTIN_UPSTREAM_MODELS_FETCHED_AT = "2026-11-23T00:00:00.000Z";

function catalogLabel(canonicalId: string, fallback: string): string {
  const model = AWS_QUICK_MODELS.find((m) => m.id === canonicalId);
  const label = (model?.displayName || model?.name || fallback).trim();
  return label.replace(/\s+via\s+Quick$/i, "").trim() || fallback;
}

function pricedUpstream(model: string | undefined): boolean | undefined {
  if (!model) return undefined;
  if (PRICE_MODELS[model]) return true;
  const bare = model.replace(/^(?:us|eu|ap|global|ca)\./, "");
  return Boolean(PRICE_MODELS[bare]);
}

function buildBuiltinUpstreamModels(): UpstreamModelEntry[] {
  // Every routable upstream tier: the base tiers from `model-config`, the experimental task lane,
  // the advanced tier and the thinking variants the router accepts as `<tier>-think`.
  const entries: UpstreamModelEntry[] = [];
  const seen = new Set<string>();
  const push = (id: string, label: string, upstreamModel?: string) => {
    if (!UPSTREAM_MODEL_ID_RE.test(id) || seen.has(id)) return;
    seen.add(id);
    const priced = pricedUpstream(upstreamModel);
    entries.push({
      id,
      label,
      contextWindow: contextWindowForModel(id),
      ...(upstreamModel ? { upstreamModel } : {}),
      ...(priced !== undefined ? { priced } : {})
    });
  };
  for (const definition of BUILTIN_MODEL_CONFIG) {
    const id = definition.quickId;
    const observed = definition.observed?.trim() || undefined;
    push(id, catalogLabel(definition.id, definition.name), observed);
    if (definition.mode === "balanced" || definition.mode === "smart") {
      const base = definition.name.replace(/\s+via\s+Quick$/i, "").trim();
      push(`${id}-think`, `${base} (Thinking)`, observed);
    }
  }
  return entries;
}


/**
 * Live evidence of which Bedrock model each tier really executes, aggregated from recent request
 * traces. The static `observed` values are hand-maintained and can drift — this map is what the
 * gateway has actually seen upstream return, so the console prefers it.
 */
export interface TierModelObservation {
  upstreamModel: string;
  requests: number;
  lastSeenAt: string;
}

export interface ObservableView {
  agentMode?: string;
  canonicalModel?: string;
  hasThinking?: boolean;
  thinkingEffort?: string;
  metrics?: { resolvedModel?: string };
  startedAt?: string;
}

/** Resolve admin rows and execution traces to the same catalog key. */
export function upstreamTierId(entry: ObservableView): string | null {
  const mode = String(entry.agentMode || "").trim().toLowerCase();
  const canonical = String(entry.canonicalModel || "").trim().toLowerCase();
  // Some upstream routes never emit thinking deltas. Older traces only recorded hasThinking.
  const effort = entry.thinkingEffort?.trim().toLowerCase();
  const thinking = effort ? effort !== "off" : entry.hasThinking;
  if (canonical === "quick-opus55" || canonical === "quick-opus55-think") {
    return thinking ? "quick-opus55-think" : "quick-opus55";
  }
  if (mode === "fast") return "quick-fast";
  if (mode === "balanced") return thinking ? "quick-balanced-think" : "quick-balanced";
  if (mode === "smart") return thinking ? "quick-smart-think" : "quick-smart";
  if (mode === "advanced") return "quick-advanced";
  return null;
}

/** Aggregates `tier -> most frequently observed upstream model` from recent traces. */
export function observeTierModels(traces: readonly ObservableView[]): Record<string, TierModelObservation> {
  const tally = new Map<string, Map<string, { requests: number; lastSeenAt: string }>>();
  for (const trace of traces) {
    const model = trace.metrics?.resolvedModel?.trim();
    const tier = upstreamTierId(trace);
    if (!model || !tier) continue;
    let byModel = tally.get(tier);
    if (!byModel) tally.set(tier, (byModel = new Map()));
    const current = byModel.get(model);
    const seenAt = trace.startedAt || "";
    if (current) {
      current.requests += 1;
      if (seenAt > current.lastSeenAt) current.lastSeenAt = seenAt;
    } else {
      byModel.set(model, { requests: 1, lastSeenAt: seenAt });
    }
  }
  const out: Record<string, TierModelObservation> = {};
  for (const [tier, byModel] of tally) {
    const winner = [...byModel.entries()].sort((a, b) => b[1].requests - a[1].requests)[0];
    if (!winner) continue;
    out[tier] = { upstreamModel: winner[0], requests: winner[1].requests, lastSeenAt: winner[1].lastSeenAt };
  }
  return out;
}

/** Overlays live observations on a payload, keeping the static value only as a labelled fallback. */
export function mergeObservationsIntoPayload<T extends { models: UpstreamModelPayload["models"] }>(
  payload: T,
  observations: Record<string, TierModelObservation>,
): T {
  // Live model_slots only lists base modes. Keep observed thinking variants visible after a refresh.
  const missing = BUILTIN_UPSTREAM_MODELS.filter(entry =>
    entry.id.endsWith("-think") && observations[entry.id] && !payload.models.some(m => m.id === entry.id));
  return {
    ...payload,
    models: [...payload.models, ...missing].map((model) => {
      const seen = observations[model.id];
      if (seen) {
        return { ...model, upstreamModel: seen.upstreamModel, observedSource: "measured" as const, observedRequests: seen.requests, observedAt: seen.lastSeenAt };
      }
      return model.upstreamModel
        ? { ...model, observedSource: "catalog" as const }
        : model;
    })
  };
}

/** Static fallback catalog, distilled from `model-config.ts` and priced against `model-prices.json`. */
export const BUILTIN_UPSTREAM_MODELS: readonly UpstreamModelEntry[] = Object.freeze(buildBuiltinUpstreamModels());

function cloneEntry(entry: UpstreamModelEntry): UpstreamModelEntry {
  return {
    id: entry.id,
    label: entry.label,
    ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.upstreamModel ? { upstreamModel: entry.upstreamModel } : {}),
    ...(entry.priced !== undefined ? { priced: entry.priced } : {}),
  };
}

export function builtinUpstreamModelSnapshot(now: () => number = Date.now): UpstreamModelCatalogSnapshot {
  const fetchedAt = Number.isFinite(Date.parse(BUILTIN_UPSTREAM_MODELS_FETCHED_AT))
    ? BUILTIN_UPSTREAM_MODELS_FETCHED_AT
    : new Date(now()).toISOString();
  return {
    models: BUILTIN_UPSTREAM_MODELS.map(cloneEntry),
    source: "builtin",
    fetchedAt,
  };
}

function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, MAX_LABEL_LENGTH);
}

/**
 * Projects upstream `model_slots` onto the builtin catalog. Unknown modes are dropped so a hostile
 * or drifted upstream payload can never inject an id outside the `quick-*` space.
 */
export function normalizeUpstreamModelSlots(slots: readonly QuickModelSlotInfo[]): UpstreamModelEntry[] {
  const builtinById = new Map(BUILTIN_UPSTREAM_MODELS.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const models: UpstreamModelEntry[] = [];
  for (const slot of slots) {
    const mode = typeof slot?.mode === "string" ? slot.mode.trim().toLowerCase() : "";
    const id = MODE_TO_QUICK_ID[mode];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const builtin = builtinById.get(id);
    const label = sanitizeLabel(slot?.label) || builtin?.label || id;
    const contextWindow = builtin?.contextWindow ?? contextWindowForModel(id);
    models.push({
      id,
      label,
      contextWindow,
      ...(builtin?.upstreamModel ? { upstreamModel: builtin.upstreamModel } : {}),
      ...(builtin?.priced !== undefined ? { priced: builtin.priced } : {}),
    });
  }
  return models;
}

/** Normalizes one untrusted cache entry; `null` means "drop it". */
function parseEntry(raw: unknown): UpstreamModelEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!UPSTREAM_MODEL_ID_RE.test(id)) return null;
  const label = sanitizeLabel(rec.label) || id;
  const contextWindow =
    typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0
      ? Math.trunc(rec.contextWindow)
      : undefined;
  const upstreamModel = sanitizeLabel(rec.upstreamModel) || undefined;
  const priced = typeof rec.priced === "boolean" ? rec.priced : undefined;
  return {
    id,
    label,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(upstreamModel ? { upstreamModel } : {}),
    ...(priced !== undefined ? { priced } : {}),
  };
}

function parseSnapshot(raw: unknown): UpstreamModelCatalogSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.source !== "fetched") return null;
  const fetchedAt = typeof rec.fetchedAt === "string" ? rec.fetchedAt.trim() : "";
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt))) return null;
  if (!Array.isArray(rec.models)) return null;
  const models: UpstreamModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of rec.models) {
    const entry = parseEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  if (models.length === 0) return null;
  return { models, source: "fetched", fetchedAt };
}

function cachePath(dataDir: string): string {
  return path.join(dataDir, UPSTREAM_MODEL_CACHE_FILE);
}

/** Reads the last successful live pull; `null` when missing, corrupt or empty. */
export function readUpstreamModelCache(dataDir?: string): UpstreamModelCatalogSnapshot | null {
  if (!dataDir) return null;
  const file = cachePath(dataDir);
  try {
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf8");
    if (!raw.trim() || raw.length > MAX_CACHE_BYTES) return null;
    return parseSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Atomically persists a `fetched` snapshot. Builtin snapshots are never cached. */
export function writeUpstreamModelCache(
  dataDir: string | undefined,
  snapshot: UpstreamModelCatalogSnapshot,
): boolean {
  if (!dataDir || snapshot.source !== "fetched") return false;
  const parsed = parseSnapshot({ ...snapshot });
  if (!parsed) return false;
  const file = cachePath(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify({ version: 1, ...parsed }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup
    }
    return false;
  }
}

/** Default live probe: `get_settings` over the account's OAuth PKCE credential. */
export async function fetchUpstreamModelSlotsFromOAuth(
  input: UpstreamModelSlotFetcherInput,
): Promise<QuickModelSlotInfo[]> {
  if (input.signal?.aborted) throw new Error("upstream model probe aborted");
  const parsed = parseQuickCredential(input.credential);
  if (parsed.mode !== "oauth" || !parsed.oauth) {
    throw new Error("credential is not an OAuth PKCE credential");
  }
  const capabilities = await fetchOAuthAccountSettings(parsed.oauth, input.proxyUrl);
  if (!capabilities) throw new Error("upstream get_settings returned no model slots");
  return capabilities.modelSlots ?? [];
}

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * Pulls the upstream catalog with the first usable OAuth credential, caches a success to `dataDir`
 * and degrades to the builtin snapshot on any failure. A failed pull leaves an existing cache intact.
 */
export async function refreshUpstreamModelCatalog(
  opts: RefreshUpstreamModelOptions = {},
): Promise<RefreshUpstreamModelResult> {
  const now = opts.now ?? Date.now;
  const fetcher = opts.fetcher ?? fetchUpstreamModelSlotsFromOAuth;
  const maxCredentials = Math.max(1, Math.trunc(opts.maxCredentials ?? 3));
  const keys = (opts.keyPool?.allManagedKeys() ?? []).filter((k) => k.enabled && k.rawKey.trim());
  if (keys.length === 0) {
    return {
      snapshot: builtinUpstreamModelSnapshot(now),
      cached: false,
      attempts: 0,
      error: "no enabled upstream credentials",
    };
  }

  const failures: string[] = [];
  let attempts = 0;
  for (const key of keys.slice(0, maxCredentials)) {
    attempts += 1;
    try {
      const slots = await fetcher({
        credential: key.rawKey,
        ...(key.proxyUrl ? { proxyUrl: key.proxyUrl } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      const models = normalizeUpstreamModelSlots(slots);
      if (models.length === 0) {
        failures.push("upstream returned no known model slots");
        continue;
      }
      const snapshot: UpstreamModelCatalogSnapshot = {
        models,
        source: "fetched",
        fetchedAt: new Date(now()).toISOString(),
      };
      const cached = writeUpstreamModelCache(opts.dataDir, snapshot);
      return {
        snapshot,
        cached,
        attempts,
        ...(failures.length > 0 ? { error: failures.join("; ") } : {}),
      };
    } catch (err) {
      failures.push(errorMessage(err));
    }
  }

  return {
    snapshot: builtinUpstreamModelSnapshot(now),
    cached: false,
    attempts,
    error: failures.join("; ") || "upstream model probe failed",
  };
}

/** Maps a snapshot onto the public admin payload (never leaks hosts, regions or slot ids). */
export function toUpstreamModelPayload(snapshot: UpstreamModelCatalogSnapshot): UpstreamModelPayload {
  return {
    models: snapshot.models.map((m) => ({
      id: m.id,
      label: m.label,
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.upstreamModel ? { upstreamModel: m.upstreamModel } : {}),
      ...(m.priced !== undefined ? { priced: m.priced } : {}),
    })),
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
  };
}

/** Snapshot served by `GET /v1/admin/upstream-models`: last cached pull, else the builtin snapshot. */
export function currentUpstreamModelSnapshot(
  dataDir?: string,
  now: () => number = Date.now,
): UpstreamModelCatalogSnapshot {
  return readUpstreamModelCache(dataDir) ?? builtinUpstreamModelSnapshot(now);
}
