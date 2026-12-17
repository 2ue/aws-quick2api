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
  /** A disabled mapping stays in the table but is not advertised by `/v1/models`. */
  enabled?: boolean;
}

/** Response contract of `GET|POST /v1/admin/model-mappings`. */
export interface ModelMappingView {
  mappings: ModelMapping[];
  updatedAt: string;
}

/** Persisted shape of `model-mappings.json`. */
interface ModelMappingFile {
  v: 2;
  /** `noCache` from older files is ignored: cache bypass is a route concern, not a mapping one. */
  mappings: Array<{ external: string; target: string; enabled?: boolean }>;
  updatedAt: string;
}

const MAX_MAPPINGS = 200;
const MAX_ID_LENGTH = 200;
const RESERVED_ID = /[\s[\](),]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Builtin baseline mappings. Targets are taken from `BUILTIN_MODEL_CONFIG` `quickId` values so a
 * default can never drift into a hand-written id that the router cannot resolve.
 */
export const DEFAULT_MODEL_MAPPINGS: readonly ModelMapping[] = Object.freeze(
  BUILTIN_MODEL_CONFIG.flatMap((definition) => {
    if (definition.mode === "advanced" || definition.lane) return [];
    const base = [{ external: definition.id, target: definition.quickId, enabled: true }];
    return definition.thinking
      ? [...base, { external: `${definition.id}${definition.thinking.suffix}`, target: `${definition.quickId}${definition.thinking.suffix}`, enabled: true }]
      : base;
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
  return { external, target, enabled: entry.enabled !== false };
}

/**
 * Persistent store for the operator model-mapping table (`<dataDir>/model-mappings.json`).
 * Reads happen through `lookup()` on every request, so a `replace()` takes effect immediately
 * without a restart.
 */
export class ModelMappingStore {
  readonly filePath?: string;
  private readonly defaults: readonly ModelMapping[];
  private mappings: ModelMapping[] = [];
  private index = new Map<string, ModelMapping>();
  private initialConfigurationCache: boolean | null = null;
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

  /** Complete persisted table, in file order. */
  get snapshot(): ModelMapping[] {
    return this.mappings.map((mapping) => ({ ...mapping }));
  }

  view(): ModelMappingView { return { mappings: this.mappings.map((mapping) => ({ ...mapping })), updatedAt: this.updatedAtValue }; }

  /** Enabled operator-defined externals, for the client-facing catalog. */
  enabledMappings(): ModelMapping[] {
    return this.mappings.filter((mapping) => mapping.enabled !== false).map((mapping) => ({ ...mapping }));
  }

  /**
   * True when the saved table still equals the seeded one. Cached because the router asks on every
   * request: the table only changes through `replace()`/`reset()`/`loadFromDisk()`, all of which
   * rebuild the index and drop the cache.
   */
  isInitialConfiguration(): boolean {
    if (this.initialConfigurationCache !== null) return this.initialConfigurationCache;
    const verdict = (() => {
      if (this.defaults.length === 0 || this.mappings.length !== this.defaults.length) return false;
      const current = new Map(this.mappings.map((mapping) => [mapping.external.toLowerCase(), mapping]));
      return this.defaults.every((initial) => {
        const mapping = current.get(initial.external.toLowerCase());
        return mapping?.target === initial.target && mapping.enabled !== false;
      });
    })();
    this.initialConfigurationCache = verdict;
    return verdict;
  }

  lookup(external: string): { mapping: ModelMapping } | undefined {
    const key = external.trim().toLowerCase();
    if (!key) return undefined;
    const mapping = this.index.get(key);
    return mapping ? { mapping } : undefined;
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
    this.mappings = accepted;
    this.updatedAtValue = nextUpdatedAt;
    this.rebuild();
    return this.view();
  }

  reset(): ModelMappingView {
    const nextUpdatedAt = new Date().toISOString();
    this.persist(this.defaults, nextUpdatedAt);
    this.mappings = this.defaults.map((mapping) => ({ ...mapping }));
    this.updatedAtValue = nextUpdatedAt;
    this.rebuild();
    return this.view();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) {
      this.mappings = this.defaults.map((mapping) => ({ ...mapping }));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (err) {
      console.warn(`[model-mappings] Ignoring unreadable ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const raw = isRecord(parsed) && Array.isArray(parsed.mappings) ? parsed.mappings : [];
    const version = isRecord(parsed) && parsed.v === 2 ? 2 : 1;
    const accepted: ModelMapping[] = [];
    const entries = version === 1 ? [...this.defaults, ...raw] : raw;
    for (const entry of entries) {
      let priorIndex = -1;
      let prior: ModelMapping | undefined;
      try {
        if (version === 1 && isRecord(entry) && typeof entry.external === "string") {
          const key = entry.external.trim().toLowerCase();
          priorIndex = accepted.findIndex((mapping) => mapping.external.toLowerCase() === key);
          if (priorIndex >= 0) prior = accepted.splice(priorIndex, 1)[0];
        }
        const normalized = validateMapping(entry, accepted);
        if (priorIndex >= 0) accepted.splice(priorIndex, 0, normalized);
        else accepted.push(normalized);
      } catch (err) {
        if (prior && priorIndex >= 0) accepted.splice(priorIndex, 0, prior);
        console.warn(`[model-mappings] Dropping invalid entry: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.mappings = accepted;
    if (isRecord(parsed) && typeof parsed.updatedAt === "string" && !Number.isNaN(Date.parse(parsed.updatedAt))) {
      this.updatedAtValue = new Date(parsed.updatedAt).toISOString();
    }
    if (version === 1) {
      try { this.persist(this.mappings, this.updatedAtValue); }
      catch (err) { console.warn(`[model-mappings] Failed to migrate ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  private persist(mappings: readonly ModelMapping[], updatedAt: string): void {
    if (!this.filePath) return;
    const payload: ModelMappingFile = {
      v: 2,
      mappings: mappings.map(({ external, target, enabled }) => ({
        external,
        target,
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
    this.index = new Map(this.mappings.map((mapping) => [mapping.external.toLowerCase(), mapping]));
    this.initialConfigurationCache = null;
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

export function activeModelMappingLookup(external: string): { mapping: ModelMapping } | undefined {
  return activeStore?.lookup(external);
}

/** Test hook: drops cached stores and the active pointer so a fresh tmpdir starts clean. */
export function _resetModelMappingStoresForTest(): void {
  stores.clear();
  activeStore = undefined;
}
