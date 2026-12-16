import { canonicalModelCatalog, isBuiltinQuickModel, resolveModelRoute } from "./model-router.js";

export { isBuiltinQuickModel };
import type { ModelSelection, QuickThinkingEffort, SDKModel } from "../aws-quick/types.js";

/** Public default model id advertised to clients (Claude-style identity). */
export const DEFAULT_MODEL = "claude-sonnet-5-5";
/** Internal default catalog id used for quota pools and capability lookups. */
export const DEFAULT_INTERNAL_MODEL = "quick-balanced";

/** Opt-in switch for the experimental task lane (see docs/task-lane-opus55.md). Default: disabled. */
export function isTaskLaneEnabled(runtimeOverride?: boolean): boolean {
  if (typeof runtimeOverride === "boolean") return runtimeOverride;
  return (process.env.TASK_LANE_ENABLED ?? "false").trim().toLowerCase() === "true";
}

/** Model ids that only work through the task lane (`scheduled-*` thread routing). */
export const TASK_LANE_MODEL_IDS = ["quick-opus55"] as const;

/**
 * Hide task-lane model ids from catalog output when the lane is disabled, so clients never
 * discover an opt-in task-stream model while the experimental lane is turned off.
 */
export function filterTaskLaneModels<T extends { id: string }>(models: T[], runtimeOverride?: boolean): T[] {
  if (isTaskLaneEnabled(runtimeOverride)) return models;
  const hidden = new Set<string>(TASK_LANE_MODEL_IDS);
  return models.filter((m) => !hidden.has(m.id));
}

export const AWS_QUICK_MODELS: SDKModel[] = canonicalModelCatalog();

export async function listLiveModels(
  _apiKey: string,
  fetcher?: (key: string) => Promise<SDKModel[]>,
  opts?: { taskLaneEnabled?: boolean },
): Promise<SDKModel[]> {
  if (fetcher) return fetcher(_apiKey);
  return filterTaskLaneModels(AWS_QUICK_MODELS, opts?.taskLaneEnabled);
}

function parseEffort(raw: unknown): QuickThinkingEffort | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const k = raw.trim().toLowerCase();
  if (k === "off" || k === "none" || k === "disabled" || k === "false") return "off";
  if (k === "low" || k === "minimal") return "low";
  if (k === "medium" || k === "mid") return "medium";
  if (k === "high") return "high";
  if (k === "xhigh" || k === "max") return "max";
  return undefined;
}




/**
 * Resolves a requested model ID, provider prefix, or Claude alias (e.g. `quick/claude-opus-5-5-high`,
 * `[aws]-quick-advanced`) to its canonical `AWS_QUICK_MODELS` ID, or `null` if unknown.
 * Used by route-level `DISABLED_MODELS`, Sub-Key allowlist, and `assertModelExists` checks so
 * aliases work on public routes and prefixes can never bypass model restrictions.
 */
export function resolveKnownModelId(
  requestedModel: string | undefined,
  opts?: { taskLaneEnabled?: boolean },
): string | null {
  if (!requestedModel || !requestedModel.trim()) return null;
  try {
    // Internal identity: `quick-*` (plus its `-think` variant). `/v1/models` advertises the
    // Claude-style public ids; DISABLED_MODELS / allowlists compare on this internal space.
    return resolveModelRoute(requestedModel, {}, { taskLaneEnabled: opts?.taskLaneEnabled, allowAdvanced: true }).internalId;
  } catch {
    return null;
  }
}

export interface ResolvedModelSelection extends ModelSelection {
  /**
   * True when thinking effort was promoted solely by Claude Code's implicit default
   * `thinking: { type: "adaptive", display: "omitted" }` on a non-`-think` base model
   * (no explicit effort override in model ID or request body).
   */
  implicitAdaptiveOmitted?: boolean;
}

export function resolveModelSelection(
  requestedModel: string | undefined,
  body: Record<string, unknown> = {},
  _modelSchema?: SDKModel,
  opts?: { taskLaneEnabled?: boolean },
): { selection: ResolvedModelSelection; canonicalId: string } {
  // Single parsing core: the feature-branch router owns alias/effort resolution; this
  // adapter projects its route onto the main-branch selection shape.
  const route = resolveModelRoute(requestedModel, body, {
    taskLaneEnabled: opts?.taskLaneEnabled,
    allowAdvanced: true,
  });
  const implicitAdaptiveOmitted = Boolean(
    route.implicitAdaptive &&
    route.thinkingEffort !== "off" &&
    route.agentMode !== "fast",
  );
  const selection: ResolvedModelSelection = {
    model: route.internalId,
    agentMode: route.agentMode,
    thinkingEffort: route.thinkingEffort,
    ...(route.explicitEffort ? { explicitThinkingEffort: true } : {}),
    ...(route.lane && opts?.taskLaneEnabled ? { lane: route.lane } : {}),
    ...(implicitAdaptiveOmitted ? { implicitAdaptiveOmitted: true } : {}),
  };
  return { selection, canonicalId: route.internalId };
}

const TASK_LANE_MODEL_SET: ReadonlySet<string> = new Set(TASK_LANE_MODEL_IDS);

export function resolveEffectiveCapabilityModelId(selection: {
  model?: string;
  lane?: string;
  agentMode: string;
  thinkingEffort?: string;
}): string {
  if (selection.lane === "task" || (selection.model && TASK_LANE_MODEL_SET.has(selection.model))) {
    return selection.model && TASK_LANE_MODEL_SET.has(selection.model) ? selection.model : "quick-opus55";
  }
  const thinkEnabled = Boolean(selection.thinkingEffort && selection.thinkingEffort !== "off");
  if (selection.agentMode === "fast") return "quick-fast";
  if (selection.agentMode === "balanced") return thinkEnabled ? "quick-balanced-think" : "quick-balanced";
  if (selection.agentMode === "smart") return thinkEnabled ? "quick-smart-think" : "quick-smart";
  if (selection.agentMode === "advanced") return "quick-advanced";
  return DEFAULT_MODEL;
}

export const DEFAULT_MODEL_CONTEXT_WINDOW = 1_000_000;
/** Live `turn_usage.context_window` for `us.anthropic.claude-haiku-5-5` (Quick Fast) is 1M tokens. */
export const FAST_MODEL_CONTEXT_WINDOW = 1_000_000;
/** Fixed release epoch for `/v1/models` entries so clients do not display `1970-01-01`. */
export const DEFAULT_MODEL_CREATED_UNIX = 1_740_000_000;

export function contextWindowForModel(modelId: string): number {
  const canonical = resolveKnownModelId(modelId) ?? modelId.trim().toLowerCase();
  return canonical === "quick-fast" ? FAST_MODEL_CONTEXT_WINDOW : DEFAULT_MODEL_CONTEXT_WINDOW;
}

export function formatOpenAiModelList(models: SDKModel[]): Array<{
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  name?: string;
  context_length: number;
  max_input_tokens: number;
}> {
  return models.map((m) => {
    const ctx = contextWindowForModel(m.id);
    return {
      id: m.id,
      object: "model",
      created: DEFAULT_MODEL_CREATED_UNIX,
      owned_by: "aws-quick",
      ...(m.displayName ? { name: m.displayName } : {}),
      context_length: ctx,
      max_input_tokens: ctx,
    };
  });
}
