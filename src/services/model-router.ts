import { requestsUltrathink } from "../core/request-params.js";
import { BUILTIN_MODEL_CONFIG, REGEX_MODEL_ALIASES, type ModelDefinition } from "./model-config.js";
import type { ModelSelection, QuickAgentMode, QuickThinkingEffort, GatewayLane, SDKModel } from "../aws-quick/types.js";
import { modelMappingDefaultsEnabled, resolveModelMappingsFilePath } from "../core/config.js";
import { GatewayError } from "../core/types.js";
import {
  _resetModelMappingStoresForTest,
  activeModelMappingLookup,
  DEFAULT_MODEL_MAPPINGS,
  getActiveModelMappingStore,
  getModelMappingStore,
  hasActiveModelMappingStore,
  installModelMappingStore,
  registerModelMappingTargetValidator,
} from "./model-mapping-store.js";

export interface ModelRoute {
  requestedModel: string;
  /** Canonical Claude-style model id kept from the feature branch (used in logs/keys). */
  canonicalModel: string;
  /** AWS Quick catalog id (`quick-*`) resolved for the `/v1/models` catalog and selection. */
  quickId: string;
  /**
   * Internal gateway id (`quick-*`, with its own `-think` variant). This is the identity used by
   * `DISABLED_MODELS`, sub-key allowlists and capability lookups; `canonicalModel` stays the
   * Claude-style public id advertised by `/v1/models`.
   */
  internalId: string;
  agentMode: QuickAgentMode;
  thinkingEffort: QuickThinkingEffort;
  lane?: GatewayLane;
  observedModel?: string;
  /** True when the caller explicitly set an effort (model suffix, bracket param or request body). */
  explicitEffort?: boolean;
  /**
   * Claude Code sends `thinking: { type: "adaptive", display: "omitted" }` by default. That is an
   * implicit promotion, not an explicit request: access control may fall back to the base model
   * when the `-think` variant is disabled instead of answering 403.
   */
  implicitAdaptive?: boolean;
  /** Request-level cache bypass: `x-no-cache: 1` header or the `[nocache]` model suffix. */
  noCache?: boolean;
  normalizations: string[];
}

const definitions = BUILTIN_MODEL_CONFIG;

interface AliasHit {
  definition: ModelDefinition;
  effort: QuickThinkingEffort;
  normalized?: string;
  thinkVariant?: boolean;
  /** True when the id itself carried an explicit effort suffix (`-high`, `-thinking`, `-ultrathink`). */
  explicitSuffix?: boolean;
}

const aliases = new Map<string, AliasHit>();
const byId = new Map<string, ModelDefinition>();
for (const definition of definitions) {
  byId.set(definition.id, definition);
  const bases = [definition.id, definition.quickId, ...definition.aliases, ...(definition.observed ? [definition.observed] : [])];
  for (const base of new Set(bases)) {
    aliases.set(base, { definition, effort: definition.mode === "advanced" ? "high" : "off" });
    if (definition.mode === "advanced") continue;
    for (const effort of ["off", "low", "medium", "high"] as const) aliases.set(`${base}-${effort}`, { definition, effort, explicitSuffix: true });
    if (definition.thinking) {
      aliases.set(`${base}${definition.thinking.suffix}`, { definition, effort: definition.thinking.defaultEffort, thinkVariant: true });
      // `-thinking` forces `effort: high` on the base model; only `-think` selects the
      // thinking catalog variant (main-branch semantics, keeps `quick-smart-thinking` on quick-smart).
      aliases.set(`${base}-thinking`, { definition, effort: "high", explicitSuffix: true });
      aliases.set(`${base}-ultrathink`, { definition, effort: "high", normalized: "ultrathink-to-high", explicitSuffix: true });
      for (const effort of ["low", "medium", "high"] as const) {
        aliases.set(`${base}-think-${effort}`, { definition, effort, thinkVariant: true, explicitSuffix: true });
        aliases.set(`${base}-thinking-${effort}`, { definition, effort, thinkVariant: true, explicitSuffix: true });
      }
    }
    aliases.set(`${base}-max`, { definition, effort: "max", explicitSuffix: true });
    aliases.set(`${base}-xhigh`, { definition, effort: "max", explicitSuffix: true });
  }
}
aliases.set("quick-balanced-think", { definition: byId.get("claude-sonnet-5-5")!, effort: "medium", thinkVariant: true });
aliases.set("quick-smart-think", { definition: byId.get("claude-opus-5-5")!, effort: "high", thinkVariant: true });
aliases.set("quick-opus55-think", { definition: byId.get("quick-opus55")!, effort: "high" });

/** Opus 5.5 free-form aliases only resolve when the experimental task lane is enabled (main behavior). */
const OPUS_55_CONDITIONAL_ALIAS_RE =
  /^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?(?:claude[-_. ]?)?opus[-_. ]?5[-_. ]?5(?:-\d{8})?$/i;

/**
 * Operator model-mapping table (`<dataDir>/model-mappings.json`, see model-mapping-store.ts).
 * The router consults it before the hardcoded aliases. The builtin baseline mirrors today's
 * alias resolution, so an unconfigured gateway behaves exactly as before.
 */
export function loadGatewayModelMappings(dataDir?: string): void {
  const defaults = modelMappingDefaultsEnabled(process.env) ? DEFAULT_MODEL_MAPPINGS : [];
  installModelMappingStore(getModelMappingStore(resolveModelMappingsFilePath(dataDir), { defaults }));
}

function matchMapping(baseId: string, opts?: { taskLaneEnabled?: boolean }): { hit: AliasHit } | undefined {
  if (!hasActiveModelMappingStore()) loadGatewayModelMappings();
  // A `-think` tier is a public model in its own right: only the effort suffix (`-low/-medium/-high`)
  // falls back to its base row, so deleting `<id>-think` really removes that model.
  const rootId = baseId.replace(/-(?:low|medium|high)$/i, "");
  const exactLookup = activeModelMappingLookup(baseId);
  const rootLookup = rootId !== baseId ? activeModelMappingLookup(rootId) : undefined;
  const activeStore = getActiveModelMappingStore();
  const initial = activeStore ? activeStore.isInitialConfiguration() : true;
  if (!initial && !baseId.startsWith("quick-")) {
    if (!exactLookup && !rootLookup) {
      throw new GatewayError(`Model '${baseId}' was not found.`, 404, "model_not_found", "model");
    }
    // An operator table that dropped `<id>-think` removes that public model: never fall back to the
    // base row. An effort variant of a think row that still exists keeps resolving through the
    // builtin suffix parsing.
    if (!exactLookup && /-think(?:-(?:low|medium|high))?$/i.test(baseId)) {
      const thinkRow = activeModelMappingLookup(baseId.replace(/-(?:low|medium|high)$/i, ""));
      if (!thinkRow || thinkRow.mapping.enabled === false) {
        throw new GatewayError(`Model '${baseId}' was not found.`, 404, "model_not_found", "model");
      }
      return undefined;
    }
    if (!exactLookup && rootLookup?.mapping.enabled === false) {
      throw new GatewayError(`Model '${baseId}' was not found.`, 404, "model_not_found", "model");
    }
  }
  // Only an exact row routes here: effort variants (`-high`) and anything else fall through to the
  // builtin alias table so its suffix parsing still applies.
  const lookup = exactLookup;
  if (!lookup) return undefined;
  // Returning undefined here would fall back to an identically named built-in alias.
  if (lookup.mapping.enabled === false) {
    throw new GatewayError(`Model '${baseId}' was not found.`, 404, "model_not_found", "model");
  }
  // The experimental task lane owns the bare Opus 5.5 aliases, so the builtin baseline defers to
  // its conditional redirect. An operator mapping for the same id is explicit and wins.
  // The task lane also owns the `-think` tier of those aliases (`claude-opus-5-5-think`), so strip the
  // modifier word before handing the id back to the builtin alias table.
  const laneBareId = baseId.replace(/[-_](off|none|disabled|low|medium|mid|high|xhigh|max|thinking|think|ultrathink)$/i, "");
  if (initial && opts?.taskLaneEnabled && (OPUS_55_CONDITIONAL_ALIAS_RE.test(baseId) || OPUS_55_CONDITIONAL_ALIAS_RE.test(rootId) || OPUS_55_CONDITIONAL_ALIAS_RE.test(laneBareId))) return undefined;
  const hit = matchDefinition(modelBase(lookup.mapping.target));
  if (!hit) return undefined;
  if (/-think(?:-(?:low|medium|high))?$/i.test(baseId) && hit.definition.thinking) {
    return { hit: { ...hit, effort: "high", thinkVariant: true } };
  }
  return { hit };
}

registerModelMappingTargetValidator((target) => {
  const hit = matchDefinition(modelBase(target));
  if (!hit) return "unknown model";
  if (hit.definition.mode === "advanced") return "target requires Quick Advanced, which is disabled by default";
  return null;
});

function modelBase(raw: string): string {
  // Strip aggregator/provider prefixes (`[aws]-`, `quick/`, `amazon-quick/`, …) BEFORE any
  // bracket handling so a leading `[aws]-` is never mistaken for an option bracket.
  let s = raw.trim().toLowerCase();
  while (true) {
    const next = s
      .replace(/^\[[^\]]+\][-_/]?/i, "")
      .replace(/^(?:amazon-quick|aws-quick|quick|aws|anthropic|openai)\//i, "")
      .trim();
    if (next === s) break;
    s = next;
  }
  // Trailing `[1m]` / `[effort=high]` option bracket and `(max)` parenthesized effort are
  // modifiers parsed by `resolveModelRoute`, not part of the model name.
  return s.replace(/\[[^\]]*\]$/, "").replace(/\([^)]*\)$/, "").trim();
}

export function canonicalModelId(raw: string): string {
  const base = modelBase(raw || "quick-balanced");
  const mapped = matchMapping(base);
  if (mapped) return mapped.hit.definition.id;
  return aliases.get(base)?.definition.id ?? base;
}

/** True when a canonical id belongs to the builtin Quick-native catalog (feature-branch). */
export function isBuiltinQuickModel(canonicalId: string): boolean {
  return byId.has(canonicalId);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseEffort(raw: unknown, field: string, normalizations: string[]): QuickThinkingEffort {
  if (typeof raw !== "string") throw new GatewayError(`${field} must be a reasoning effort string.`, 400, "invalid_reasoning_effort", field);
  switch (raw.trim().toLowerCase()) {
    case "off": case "none": case "disabled": case "false": return "off";
    case "low": case "minimal": return "low";
    case "medium": case "mid": return "medium";
    case "high": return "high";
    case "max": case "xhigh": return "max";
    case "ultrathink":
      normalizations.push(`${field}:ultrathink-to-high`);
      return "high";
    default: throw new GatewayError(`Unsupported ${field}; use off, low, medium, high or max.`, 400, "invalid_reasoning_effort", field);
  }
}

function matchDefinition(baseId: string, opts?: { taskLaneEnabled?: boolean }): AliasHit | undefined {
  const exact = aliases.get(baseId);
  // Conditional Opus 5.5 alias (main-branch task-lane semantics): with the lane ON, a bare
  // `claude-opus-5-5` / `claude-opus-5.5-high` style alias targets the experimental task-stream
  // model instead of the regular smart tier. Preserve the same effort as the ordinary alias.
  if (opts?.taskLaneEnabled) {
    const bare = baseId.replace(/[-_](off|none|disabled|low|medium|mid|high|xhigh|max|thinking|think|ultrathink)$/i, "");
    if (OPUS_55_CONDITIONAL_ALIAS_RE.test(baseId) || OPUS_55_CONDITIONAL_ALIAS_RE.test(bare)) {
      const source = exact ?? matchDefinition(baseId.replace(/_([^_]+)$/, "-$1"));
      return {
        definition: byId.get("quick-opus55")!,
        effort: source?.effort ?? "off",
        ...(source?.explicitSuffix ? { explicitSuffix: true } : {}),
      };
    }
  }
  if (exact) return exact;
  // Hyphenated modifier suffixes (`-think`, `-thinking`, `-high`, `-max`, …) are parsed here so
  // alias families keep working for arbitrary version ids (`claude-opus-4-6-think`).
  const hyphen = /^(.+?)-(think|thinking|off|none|disabled|low|medium|mid|high|xhigh|max|ultrathink)$/i.exec(baseId);
  const strippedId = hyphen?.[1];
  const suffixWord = hyphen?.[2]?.toLowerCase();
  // `-think` selects the thinking catalog variant; `-thinking` only forces `effort: high`
  // on the base model (main-branch semantics).
  const wantsThink = suffixWord === "think";
  if (strippedId) {
    const strippedExact = aliases.get(strippedId);
    if (strippedExact) {
      if (wantsThink && strippedExact.definition.thinking) {
        return { definition: strippedExact.definition, effort: "high", thinkVariant: true };
      }
      if (!wantsThink) {
        const effort = suffixWord === "thinking" ? "high" : parseEffort(suffixWord, "model.effort", []);
        return { definition: strippedExact.definition, effort, explicitSuffix: true, ...(strippedExact.thinkVariant ? { thinkVariant: true } : {}) };
      }
    }
  }
  for (const alias of REGEX_MODEL_ALIASES) {
    if (!alias.re.test(baseId)) continue;
    const regexThink = wantsThink || /think/i.test(baseId);
    const defId = regexThink && alias.thinkDefinitionId ? alias.thinkDefinitionId : alias.definitionId;
    const definition = byId.get(defId);
    if (!definition) continue;
    return {
      definition,
      effort: regexThink && definition.thinking ? "high" : "off",
      thinkVariant: regexThink,
    };
  }
  if (strippedId) {
    for (const alias of REGEX_MODEL_ALIASES) {
      if (!alias.re.test(strippedId)) continue;
      const defId = wantsThink && alias.thinkDefinitionId ? alias.thinkDefinitionId : alias.definitionId;
      const definition = byId.get(defId);
      if (!definition) continue;
      return {
        definition,
        effort: wantsThink ? (definition.thinking ? "high" : "off")
          : suffixWord === "thinking" ? "high" : parseEffort(suffixWord, "model.effort", []),
        ...(wantsThink ? { thinkVariant: true } : { explicitSuffix: true }),
      };
    }
  }
  // Free-form `gpt-max` / `advanced` families (main-branch fuzzy fallback).
  if (/(?:^|[-_.\/\s])gpt[-_ ]?max(?:$|[-_.\s])|advanced/i.test(baseId)) {
    const definition = byId.get("quick-advanced");
    if (definition) return { definition, effort: "high" };
  }
  return undefined;
}

export interface ResolveModelRouteOptions {
  allowAdvanced?: boolean;
  taskLaneEnabled?: boolean;
}

export function resolveModelRoute(
  requestedModel: string | undefined,
  body: Record<string, unknown> = {},
  opts: ResolveModelRouteOptions | boolean = {},
): ModelRoute {
  const allowAdvanced = typeof opts === "boolean" ? opts : Boolean(opts.allowAdvanced);
  const taskLaneEnabled = typeof opts === "object" && opts !== null ? Boolean(opts.taskLaneEnabled) : false;
  const raw = requestedModel?.trim() || "quick-balanced";
  const preStripped = raw.replace(/^\[[^\]]+\][-_/]?/i, "");
  if (!preStripped.trim() && /^\[/.test(raw.trim())) {
    // Prefix-only strings such as `[aws]-` or `quick/` are not real models (404, not 400).
    throw new GatewayError(`Model '${raw}' was not found.`, 404, "model_not_found", "model");
  }
  if (!/^[^\[\]]+(?:\[[^\[\]]+\])?$/.test(preStripped)) throw new GatewayError("Invalid model option syntax.", 400, "invalid_model_option", "model");
  const baseId = modelBase(raw);
  const mapped = matchMapping(baseId, { taskLaneEnabled });
  const found = mapped?.hit ?? matchDefinition(baseId, { taskLaneEnabled });
  if (!found) throw new GatewayError(`Model '${raw}' was not found.`, 404, "model_not_found", "model");
  if (found.definition.mode === "advanced" && !allowAdvanced) {
    throw new GatewayError("Quick Advanced is not enabled by this gateway.", 403, "model_not_available", "model");
  }
  // Cache bypass is decided by the route prefix / `x-no-cache` / `[nocache]` suffix only.
  let noCache = false;
  const normalizations: string[] = found.normalized ? [found.normalized] : [];
  if (mapped) normalizations.push("mapping:applied");
  let effort = found.effort;
  let effortExplicit = Boolean(found.explicitSuffix);
  // `quick-balanced(xhigh)` / `claude-opus-5.5(max)`: the parenthesized effort is an explicit
  // modifier on the model name (main-branch syntax).
  const parenEffort = /\(([^)]+)\)(?:\[[^\]]+\])?$/.exec(raw)?.[1];
  if (parenEffort && !found.explicitSuffix) {
    effort = parseEffort(parenEffort, "model.effort", normalizations);
    effortExplicit = true;
  }
  const bracket = /\[([^\]]*)\]$/.exec(raw)?.[1];
  if (bracket) {
    for (const option of bracket.split(",")) {
      const [key, value] = option.split("=").map((s) => s.trim());
      // `[1m]` / `context=1m` is the Claude Code 1M-context suffix: accepted and ignored here
      // (the catalog already advertises a 1M window for Quick-native models).
      if (option === "1m" || option === "1M") continue;
      if (key === "context" && (value === "1m" || value === "1M")) continue;
      const optionKey = key.toLowerCase();
      if (optionKey === "nocache" || optionKey === "no_cache" || optionKey === "no-cache") {
        if (value !== undefined && value !== "" && !["1", "true", "yes", "on"].includes(value.toLowerCase())) {
          throw new GatewayError("nocache accepts 1, true, yes or on.", 400, "invalid_model_option", "model");
        }
        noCache = true;
        continue;
      }
      if (optionKey !== "effort" && optionKey !== "thinking_effort") throw new GatewayError(`Unknown model option '${key}'.`, 400, "invalid_model_option", "model");
      effort = parseEffort(value, "model.effort", normalizations);
      effortExplicit = true;
    }
  }
  // An effort spelled in the model id (`quick-smart-max`, `quick-smart[effort=max]`, `(max)`) wins
  // over generic client enablement defaults (`thinking: { type: "adaptive" }`).
  const modelExplicitEffort = effortExplicit;
  const modelLocksThinkingOff = modelExplicitEffort && effort === "off";
  // A `-think` model ships thinking ON by default; an explicit `thinking: disabled` simply turns it
  // off instead of colliding with any effort the request also carries.
  const modelThinkDefault = Boolean(found.thinkVariant);
  const reasoning = record(body.reasoning);
  const outputConfig = record(body.output_config);
  const thinking = record(body.thinking);
  if (thinking?.type !== undefined && !["enabled", "adaptive", "disabled"].includes(String(thinking.type))) {
    throw new GatewayError("thinking.type must be enabled, adaptive or disabled.", 400, "invalid_reasoning_effort", "thinking.type");
  }
  for (const [field, value] of [["thinking.enabled", thinking?.enabled], ["enable_thinking", body.enable_thinking]] as const) {
    if (value !== undefined && typeof value !== "boolean") throw new GatewayError(`${field} must be a boolean.`, 400, "invalid_reasoning_effort", field);
  }
  const fields: Array<[string, unknown]> = [
    ["reasoning_effort", body.reasoning_effort], ["thinking_effort", body.thinking_effort],
    ["effort", body.effort], ["reasoning.effort", reasoning?.effort], ["output_config.effort", outputConfig?.effort], ["thinking.effort", thinking?.effort],
  ];
  const explicit = fields.filter(([, value]) => value !== undefined).map(([key, value]) => parseEffort(value, key, normalizations));
  const budgetDisablesThinking = thinking?.budget_tokens === 0;
  if (thinking?.budget_tokens !== undefined && thinking.type !== "disabled" && !budgetDisablesThinking) {
    const budget = thinking.budget_tokens;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) throw new GatewayError("thinking.budget_tokens must be positive.", 400, "invalid_reasoning_effort", "thinking.budget_tokens");
    // Anthropic effort tiers: >=16384 budget is the `max` tier (main-branch semantics).
    const approximate = budget < 2048 ? "low" : budget < 8192 ? "medium" : budget < 16384 ? "high" : "max";
    // A budget hint never overrides an effort spelled in the model id, and never unlocks a
    // `-off` model (main-branch precedence: model id > request body defaults).
    if (!explicit.length && !modelLocksThinkingOff && !modelExplicitEffort) explicit.push(approximate);
    normalizations.push("thinking.budget_tokens:approximate");
  }
  if (new Set(explicit).size > 1) throw new GatewayError("Conflicting reasoning effort parameters.", 400, "conflicting_reasoning_effort");
  if (explicit.length && modelExplicitEffort && effort === "off") {
    // An explicit OFF spelled in the model id (`quick-smart-off`, `quick-smart[effort=off]`) is a
    // hard lock: a request-body effort can never re-enable thinking (main "explicit off precedence").
    normalizations.push("model:effort-precedence");
  } else if (explicit.length) {
    effort = explicit[0]!;
    effortExplicit = true;
  }
  const disabled = body.thinking === false || thinking?.type === "disabled" || thinking?.enabled === false || body.enable_thinking === false || budgetDisablesThinking;
  const enabled = !budgetDisablesThinking && (
    body.thinking === true || thinking?.type === "enabled" || thinking?.type === "adaptive" ||
    thinking?.enabled === true || body.enable_thinking === true
  );
  const keywordEffort = !disabled && !explicit.length && !modelExplicitEffort &&
    (body.ultrathinkRequested === true || requestsUltrathink(body.input ?? body.messages));
  const implicitAdaptive = Boolean(
    !keywordEffort && !disabled && !explicit.length && !modelExplicitEffort &&
    thinking?.type === "adaptive" && thinking?.display === "omitted" &&
    body.enable_thinking === undefined,
  );
  if (
    (disabled && enabled) ||
    (!modelLocksThinkingOff && !modelThinkDefault && disabled && explicit.length && effort !== "off")
  ) {
    throw new GatewayError("Thinking enablement conflicts with reasoning effort.", 400, "conflicting_reasoning_effort");
  }
  if (disabled) {
    effort = "off";
    effortExplicit = true;
  } else if (enabled && !explicit.length && !modelLocksThinkingOff && !modelExplicitEffort) {
    effort = "high";
    effortExplicit = !implicitAdaptive;
  }
  if (keywordEffort) {
    effort = "high";
    effortExplicit = true;
    normalizations.push("ultrathink:high");
  }
  if (found.definition.mode === "fast" && effort !== "off") {
    normalizations.push("fast:thinking-off");
    effort = "off";
  }
  if (found.definition.mode === "advanced" && effort === "off") {
    normalizations.push("advanced:thinking-high");
    effort = "high";
  }
  return {
    requestedModel: raw,
    canonicalModel: found.thinkVariant && found.definition.thinking
      ? `${found.definition.id}${found.definition.thinking.suffix}`
      : found.definition.id,
    quickId: found.definition.quickId,
    internalId: found.thinkVariant && found.definition.thinking
      ? `${found.definition.quickId}${found.definition.thinking.suffix}`
      : found.definition.quickId,
    agentMode: found.definition.mode,
    thinkingEffort: effort,
    ...(found.definition.lane ? { lane: found.definition.lane } : {}),
    ...(found.definition.observed ? { observedModel: found.definition.observed } : {}),
    ...(effortExplicit ? { explicitEffort: true } : {}),
    ...(implicitAdaptive ? { implicitAdaptive: true } : {}),
    ...(noCache ? { noCache: true } : {}),
    normalizations,
  };
}

export function routeSelection(route: ModelRoute): ModelSelection {
  return { model: route.quickId, agentMode: route.agentMode, thinkingEffort: route.thinkingEffort };
}

/**
 * Request-level cache bypass (`x-no-cache: 1`). Kept next to the `[nocache]` model suffix so both
 * paths share one definition; the HTTP layer ORs this with `route.noCache`.
 */
export function noCacheRequested(headers: Record<string, string | string[] | undefined> | undefined): boolean {
  const raw = headers?.["x-no-cache"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/** Test hook: drop the installed mapping store so the builtin baseline applies again. */
export function _resetModelMappingRuntimeForTest(): void {
  _resetModelMappingStoresForTest();
}

/** Directory projection of the builtin model configuration (used by the v1/models catalog). */
export function canonicalModelCatalog(): SDKModel[] {
  const catalog: SDKModel[] = definitions.filter((d) => d.mode !== "advanced").flatMap((d) => {
    const base: SDKModel = {
      id: d.id,
      name: d.name,
      displayName: d.name,
      agentMode: d.mode,
      thinkingEffort: d.mode === "advanced" ? "high" : "off",
      ...(d.lane ? { lane: d.lane } : {}),
      parameters: d.mode === "fast" ? [] : [{ id: "effort", values: ["off", "low", "medium", "high", "max"] }],
    };
    return !d.thinking ? [base] : [
      base,
      {
        ...base,
        id: `${d.id}${d.thinking.suffix}`,
        name: `${d.name} (Thinking)`,
        displayName: `${d.name} (Thinking)`,
        thinkingEffort: d.thinking.defaultEffort,
      },
    ];
  });
  return catalog;
}
