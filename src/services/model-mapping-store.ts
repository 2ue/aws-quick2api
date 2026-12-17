import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GatewayError } from "../core/types.js";
import { BUILTIN_MODEL_CONFIG } from "./model-config.js";

/**
 * Operator-configurable alias for a public (client-visible) model id.
 * `target` is an internal gateway model id (`quick-*`, optionally with its `-think` suffix).
 */
export interface ModelMapping {
  external: string;
  target: string;
  noCache: boolean;
  /** A disabled mapping stays in the table but is not advertised by `/v1/models`. */
  enabled?: boolean;
}

/** One row of the merged console table: builtin baseline plus operator overrides. */
export interface ModelMappingRow extends ModelMapping {
  source: ModelMappingSource;
}

/** Response contract of `GET|POST /v1/admin/model-mappings`. */
export interface ModelMappingView {
  mappings: ModelMappingRow[];
  updatedAt: string;
}

export type ModelMappingSource = "default" | "user";

/** Persisted shape of `model-mappings.json` (only operator overrides are stored). */
interface ModelMappingFile {
  v: 1;
  mappings: Array<{ external: string; target: string; noCache?: boolean; enabled?: boolean }>;
  updatedAt: string;
}

const MAX_MAPPINGS = 200;
const MAX_ID_LENGTH = 200;
const RESERVED_ID = /[\s[\](),]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function builtinQuickId(external: string): string | undefined {
  return BUILTIN_MODEL_CONFIG.find((definition) => definition.id === external)?.quickId;
}

/**
 * Builtin baseline mappings. Targets are taken from `BUILTIN_MODEL_CONFIG` `quickId` values so a
 * default can never drift into a hand-written id that the router cannot resolve.
 */
export const DEFAULT_MODEL_MAPPINGS: readonly ModelMapping[] = Object.freeze(
  ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].flatMap((external) => {
    const target = builtinQuickId(external);
    return target ? [{ external, target, noCache: false }] : [];
  }),
);

/**
 * Semantic check for a mapping target, provided by the router (it owns the catalog). Returning a
 * message rejects the mapping; `undefined`/`null` accepts it.
 */
export type ModelMappingTargetValidator = (target: string) => string | null | undefined;

let targetValidator: ModelMappingTargetValidator | undefined;

/** Registered by `model-router.ts` at module load; keeps this store free of catalog imports. */
export function registerModelMappingTargetValidator(validator: ModelMappingTargetValidator): void {
  targetValidator = validator;
}

function normalizeMappingId(value: unknown, field: "external" | "target"): string {
  if (typeof value !== "string") {
    throw new GatewayError(`Model mapping ${field} must be a string.`, 400, "invalid_model_mapping", field);
  }
  const id = value.trim();
  if (!id) throw new GatewayError(`Model mapping ${field} must not be empty.`, 400, "invalid_model_mapping", field);
  if (id.length > MAX_ID_LENGTH) {
    throw new GatewayError(`Model mapping ${field} must be at most ${MAX_ID_LENGTH} characters.`, 400, "invalid_model_mapping", field);
  }
  if (RESERVED_ID.test(id)) {
    throw new GatewayError(`Model mapping ${field} must be a single model id without option brackets or spaces.`, 400, "invalid_model_mapping", field);
  }
  return id;
}

function validateMapping(entry: unknown, accepted: readonly ModelMapping[]): ModelMapping {
  if (!isRecord(entry)) {
    throw new GatewayError("Each model mapping must be an object with external and target.", 400, "invalid_model_mapping");
  }
  const external = normalizeMappingId(entry.external, "external");
  const target = normalizeMappingId(entry.target, "target");
  if (entry.noCache !== undefined && typeof entry.noCache !== "boolean") {
    throw new GatewayError("Model mapping noCache must be a boolean.", 400, "invalid_model_mapping", "noCache");
  }
  if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
    throw new GatewayError("Model mapping enabled must be a boolean.", 400, "invalid_model_mapping", "enabled");
  }
  const key = external.toLowerCase();
  if (accepted.some((mapping) => mapping.external.toLowerCase() === key)) {
    throw new GatewayError(`Duplicate model mapping for '${external}'.`, 400, "invalid_model_mapping", "external");
  }
  const reason = targetValidator?.(target);
  if (reason) {
    throw new GatewayError(`Invalid model mapping target '${target}': ${reason}.`, 400, "invalid_model_mapping", "target");
  }
  return entry.enabled === false
    ? { external, target, noCache: entry.noCache === true, enabled: false }
    : { external, target, noCache: entry.noCache === true };
}

/**
 * Persistent store for the operator model-mapping table (`<dataDir>/model-mappings.json`).
 * Reads happen through `lookup()` on every request, so a `replace()` takes effect immediately
 * without a restart.
 */
export class ModelMappingStore {
  readonly filePath?: string;
  private readonly defaults: readonly ModelMapping[];
  private userMappings: ModelMapping[] = [];
  private mergedMappings: ModelMapping[] = [];
  private userIndex = new Map<string, ModelMapping>();
  private defaultIndex = new Map<string, ModelMapping>();
  private updatedAtValue: string;

  constructor(opts?: {
    filePath?: string;
    /** `undefined` uses the builtin baseline; `[]` disables it (env `MODEL_MAPPINGS_DEFAULTS=false`). */
    defaults?: readonly ModelMapping[];
  }) {
    this.filePath = opts?.filePath;
    this.defaults = opts?.defaults ?? DEFAULT_MODEL_MAPPINGS;
    this.updatedAtValue = new Date().toISOString();
    this.loadFromDisk();
    this.rebuild();
  }

  /** Operator-only overrides, in file order. */
  get userSnapshot(): ModelMapping[] {
    return this.userMappings.map((mapping) => ({ ...mapping }));
  }

  /** Merged view advertised to the console: builtin baseline plus operator overrides. */
  view(): ModelMappingView {
    const rows: ModelMappingRow[] = this.mergedMappings.map((mapping) => ({
      ...mapping,
      enabled: mapping.enabled !== false,
      source: this.userIndex.has(mapping.external.toLowerCase()) ? "user" : "default"
    }));
    return { mappings: rows, updatedAt: this.updatedAtValue };
  }

  /** Enabled operator-defined externals, for the client-facing catalog. */
  enabledUserExternals(): ModelMapping[] {
    return this.userMappings.filter((mapping) => mapping.enabled !== false).map((mapping) => ({ ...mapping }));
  }

  lookup(external: string): { mapping: ModelMapping; source: ModelMappingSource } | undefined {
    const key = external.trim().toLowerCase();
    if (!key) return undefined;
    const user = this.userIndex.get(key);
    if (user) return { mapping: user, source: "user" };
    const builtin = this.defaultIndex.get(key);
    return builtin ? { mapping: builtin, source: "default" } : undefined;
  }

  /** Replaces the whole operator table, validates first, then persists, then hot-swaps memory. */
  replace(rawMappings: unknown): ModelMappingView {
    if (!Array.isArray(rawMappings)) {
      throw new GatewayError("mappings must be an array.", 400, "invalid_model_mapping", "mappings");
    }
    if (rawMappings.length > MAX_MAPPINGS) {
      throw new GatewayError(`At most ${MAX_MAPPINGS} model mappings are allowed.`, 400, "invalid_model_mapping", "mappings");
    }
    const accepted: ModelMapping[] = [];
    for (const entry of rawMappings) accepted.push(validateMapping(entry, accepted));
    const nextUpdatedAt = new Date().toISOString();
    this.persist(accepted, nextUpdatedAt);
    this.userMappings = accepted;
    this.updatedAtValue = nextUpdatedAt;
    this.rebuild();
    return this.view();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (err) {
      console.warn(`[model-mappings] Ignoring unreadable ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const raw = isRecord(parsed) && Array.isArray(parsed.mappings) ? parsed.mappings : [];
    const accepted: ModelMapping[] = [];
    for (const entry of raw) {
      try {
        accepted.push(validateMapping(entry, accepted));
      } catch (err) {
        console.warn(`[model-mappings] Dropping invalid entry: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.userMappings = accepted;
    if (isRecord(parsed) && typeof parsed.updatedAt === "string" && !Number.isNaN(Date.parse(parsed.updatedAt))) {
      this.updatedAtValue = new Date(parsed.updatedAt).toISOString();
    }
  }

  private persist(mappings: readonly ModelMapping[], updatedAt: string): void {
    if (!this.filePath) return;
    const payload: ModelMappingFile = {
      v: 1,
      mappings: mappings.map(({ external, target, noCache, enabled }) => ({
        external,
        target,
        noCache,
        ...(enabled === false ? { enabled: false } : {})
      })),
      updatedAt,
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* ignore on filesystems without POSIX modes */ }
      renameSync(tmp, this.filePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw new GatewayError(
        `Failed to persist model mappings: ${err instanceof Error ? err.message : String(err)}`,
        500,
        "model_mapping_persist_failed",
      );
    }
  }

  private rebuild(): void {
    this.defaultIndex = new Map(this.defaults.map((mapping) => [mapping.external.toLowerCase(), mapping]));
    this.userIndex = new Map(this.userMappings.map((mapping) => [mapping.external.toLowerCase(), mapping]));
    const merged: ModelMapping[] = [];
    const seen = new Set<string>();
    for (const mapping of this.defaults) {
      const key = mapping.external.toLowerCase();
      const override = this.userIndex.get(key);
      merged.push({ ...(override ?? mapping) });
      seen.add(key);
    }
    for (const mapping of this.userMappings) {
      if (!seen.has(mapping.external.toLowerCase())) merged.push({ ...mapping });
    }
    this.mergedMappings = merged;
  }
}

const stores = new Map<string, ModelMappingStore>();
let activeStore: ModelMappingStore | undefined;

/** Process-wide registry keyed by file path, so the console and the router see one table. */
export function getModelMappingStore(filePath?: string, opts?: { defaults?: readonly ModelMapping[] }): ModelMappingStore {
  const key = filePath ? path.resolve(filePath) : "<memory>";
  const existing = stores.get(key);
  if (existing) return existing;
  const store = new ModelMappingStore({ ...(filePath ? { filePath } : {}), ...(opts?.defaults ? { defaults: opts.defaults } : {}) });
  stores.set(key, store);
  return store;
}

/** Marks the store the router resolves against; called by the admin route on first touch. */
export function installModelMappingStore(store: ModelMappingStore): void {
  activeStore = store;
}

export function hasActiveModelMappingStore(): boolean {
  return Boolean(activeStore);
}

export function getActiveModelMappingStore(): ModelMappingStore | undefined {
  return activeStore;
}

export function activeModelMappingLookup(external: string): { mapping: ModelMapping; source: ModelMappingSource } | undefined {
  return activeStore?.lookup(external);
}

/** Test hook: drops cached stores and the active pointer so a fresh tmpdir starts clean. */
export function _resetModelMappingStoresForTest(): void {
  stores.clear();
  activeStore = undefined;
}
