import { BUILTIN_MODEL_CONFIG, REGEX_MODEL_ALIASES, type ModelDefinition } from "./model-config.js";
import type { ModelSelection, QuickAgentMode, QuickThinkingEffort, GatewayLane, SDKModel } from "../aws-quick/types.js";
import { GatewayError } from "../core/types.js";

export interface ModelRoute {
  requestedModel: string;
  /** Canonical Claude-style model id kept from the feature branch (used in logs/keys). */
  canonicalModel: string;
  /** AWS Quick catalog id (`quick-*`) resolved for the `/v1/models` catalog and selection. */
  quickId: string;
  agentMode: QuickAgentMode;
  thinkingEffort: QuickThinkingEffort;
  lane?: GatewayLane;
  observedModel?: string;
  /** True when the caller explicitly set an effort (model suffix, bracket param or request body). */
  explicitEffort?: boolean;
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
      aliases.set(`${base}-thinking`, { definition, effort: "high", thinkVariant: true, explicitSuffix: true });
      aliases.set(`${base}-ultrathink`, { definition, effort: "high", normalized: "ultrathink-to-high", explicitSuffix: true });
      for (const effort of ["low", "medium", "high"] as const) {
        aliases.set(`${base}-think-${effort}`, { definition, effort, thinkVariant: true, explicitSuffix: true });
        aliases.set(`${base}-thinking-${effort}`, { definition, effort, thinkVariant: true, explicitSuffix: true });
      }
    }
    aliases.set(`${base}-max`, { definition, effort: "high", normalized: "max-to-high", explicitSuffix: true });
    aliases.set(`${base}-xhigh`, { definition, effort: "high", normalized: "xhigh-to-high", explicitSuffix: true });
  }
}
aliases.set("quick-balanced-think", { definition: byId.get("claude-sonnet-5-5")!, effort: "medium", thinkVariant: true });
aliases.set("quick-smart-think", { definition: byId.get("claude-opus-5-5")!, effort: "high", thinkVariant: true });
aliases.set("quick-opus55-think", { definition: byId.get("quick-opus55")!, effort: "high" });

/** Opus 5.5 free-form aliases only resolve when the experimental task lane is enabled (main behavior). */
const OPUS_55_CONDITIONAL_ALIAS_RE =
  /^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?(?:claude[-_. ]?)?opus[-_. ]?5[-_. ]?5(?:-\d{8})?$/i;

function modelBase(raw: string): string {
  return raw.split("[")[0]!.trim().toLowerCase().replace(/\([^)]*\)$/, "").trim();
}

export function canonicalModelId(raw: string): string {
  const base = modelBase(raw || "quick-balanced");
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
    case "max": case "xhigh": case "ultrathink":
      normalizations.push(`${field}:${raw.trim().toLowerCase()}-to-high`);
      return "high";
    default: throw new GatewayError(`Unsupported ${field}; use off, low, medium or high.`, 400, "invalid_reasoning_effort", field);
  }
}

function latestUserText(body: Record<string, unknown>): string {
  if (typeof body.input === "string") return body.input;
  const messages = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const msg = record(messages[index]);
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string" && msg.content.trim()) return msg.content;
    if (!Array.isArray(msg.content)) continue;
    const text = msg.content.flatMap((block) => {
      const value = record(block);
      return value && (value.type === "text" || value.type === "input_text") && typeof value.text === "string" ? [value.text] : [];
    }).join("\n");
    if (text.trim()) return text;
  }
  return "";
}

function matchDefinition(baseId: string, opts?: { taskLaneEnabled?: boolean }): AliasHit | undefined {
  const exact = aliases.get(baseId);
  if (exact) return exact;
  if (opts?.taskLaneEnabled && OPUS_55_CONDITIONAL_ALIAS_RE.test(baseId)) {
    return { definition: byId.get("quick-opus55")!, effort: "off" };
  }
  for (const alias of REGEX_MODEL_ALIASES) {
    if (!alias.re.test(baseId)) continue;
    const wantsThink = /think/i.test(baseId);
    const defId = wantsThink && alias.thinkDefinitionId ? alias.thinkDefinitionId : alias.definitionId;
    const definition = byId.get(defId);
    if (!definition) continue;
    return {
      definition,
      effort: wantsThink && definition.thinking ? "high" : "off",
      thinkVariant: wantsThink,
    };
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
  if (!/^[^\[\]]+(?:\[[^\[\]]+\])?$/.test(raw)) throw new GatewayError("Invalid model option syntax.", 400, "invalid_model_option", "model");
  const found = matchDefinition(modelBase(raw), { taskLaneEnabled });
  if (!found) throw new GatewayError(`Model '${raw}' was not found.`, 404, "model_not_found", "model");
  if (found.definition.mode === "advanced" && !allowAdvanced) {
    throw new GatewayError("Quick Advanced is not enabled by this gateway.", 403, "model_not_available", "model");
  }
  const normalizations: string[] = found.normalized ? [found.normalized] : [];
  let effort = found.effort;
  let effortExplicit = Boolean(found.explicitSuffix);
  const bracket = /\[([^\]]*)\]$/.exec(raw)?.[1];
  if (bracket) {
    effortExplicit = true;
    for (const option of bracket.split(",")) {
      const [key, value] = option.split("=").map((s) => s.trim());
      if (key !== "effort" && key !== "thinking_effort") throw new GatewayError(`Unknown model option '${key}'.`, 400, "invalid_model_option", "model");
      effort = parseEffort(value, "model.effort", normalizations);
    }
  }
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
  if (thinking?.budget_tokens !== undefined && thinking.type !== "disabled") {
    const budget = thinking.budget_tokens;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) throw new GatewayError("thinking.budget_tokens must be positive.", 400, "invalid_reasoning_effort", "thinking.budget_tokens");
    const approximate = budget < 2048 ? "low" : budget < 8192 ? "medium" : "high";
    if (!explicit.length) explicit.push(approximate);
    normalizations.push("thinking.budget_tokens:approximate");
  }
  if (new Set(explicit).size > 1) throw new GatewayError("Conflicting reasoning effort parameters.", 400, "conflicting_reasoning_effort");
  if (explicit.length) {
    effort = explicit[0]!;
    effortExplicit = true;
  }
  const disabled = body.thinking === false || thinking?.type === "disabled" || thinking?.enabled === false || body.enable_thinking === false;
  const enabled = body.thinking === true || thinking?.type === "enabled" || thinking?.type === "adaptive" || thinking?.enabled === true || body.enable_thinking === true;
  if (disabled && enabled || disabled && explicit.length && effort !== "off" || enabled && explicit.length && effort === "off") {
    throw new GatewayError("Thinking enablement conflicts with reasoning effort.", 400, "conflicting_reasoning_effort");
  }
  if (disabled) {
    effort = "off";
    effortExplicit = true;
  } else if (enabled && !explicit.length) {
    effort = "high";
    effortExplicit = true;
  }
  if (!disabled && !explicit.length && !bracket && /\bultrathink\b/i.test(latestUserText(body))) {
    effort = "high";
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
    canonicalModel: found.definition.id,
    quickId: found.definition.quickId,
    agentMode: found.definition.mode,
    thinkingEffort: effort,
    ...(found.definition.lane ? { lane: found.definition.lane } : {}),
    ...(found.definition.observed ? { observedModel: found.definition.observed } : {}),
    ...(effortExplicit ? { explicitEffort: true } : {}),
    normalizations,
  };
}

export function routeSelection(route: ModelRoute): ModelSelection {
  return { model: route.quickId, agentMode: route.agentMode, thinkingEffort: route.thinkingEffort };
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
