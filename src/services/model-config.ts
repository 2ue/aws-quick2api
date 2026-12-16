import type { QuickAgentMode, QuickThinkingEffort } from "../aws-quick/types.js";

export interface ModelDefinition {
  /** Canonical model id exposed to clients (Claude-style naming kept from the feature branch). */
  id: string;
  /** AWS Quick catalog id (`quick-*`) used by `/v1/models` and gateway-internal selection. */
  quickId: string;
  mode: QuickAgentMode;
  name: string;
  /** Task-lane marker (main branch experimental Opus 5.5 task-stream routing). */
  lane?: "task";
  thinking?: { suffix: string; defaultEffort: QuickThinkingEffort };
  observed?: string;
  aliases: string[];
}

export const BUILTIN_MODEL_CONFIG: readonly ModelDefinition[] = [
  {
    id: "claude-haiku-5-5",
    quickId: "quick-fast",
    mode: "fast",
    name: "Claude Haiku 5.5 via Quick",
    observed: "us.anthropic.claude-haiku-5-5",
    aliases: [
      "quick-fast", "quick-haiku-5.5", "amazon-fast", "fast", "haiku", "claude-haiku-5.5",
      "claude-haiku", "gpt-luna", "luna",
    ],
  },
  {
    id: "claude-sonnet-5-5",
    quickId: "quick-balanced",
    mode: "balanced",
    thinking: { suffix: "-think", defaultEffort: "high" },
    name: "Claude Sonnet 5.5 via Quick",
    observed: "us.anthropic.claude-sonnet-5-5",
    aliases: [
      "quick-balanced", "quick-sonnet-5.5", "amazon-balanced", "balanced", "sonnet",
      "claude-sonnet-5.5", "claude-sonnet", "auto", "default", "gpt-terra", "terra",
    ],
  },
  {
    id: "claude-opus-5-5",
    quickId: "quick-smart",
    mode: "smart",
    thinking: { suffix: "-think", defaultEffort: "high" },
    name: "Claude Opus 5.5 via Quick",
    observed: "us.anthropic.claude-opus-5-5",
    aliases: [
      "quick-smart", "quick-opus-5.5", "amazon-smart", "smart", "opus", "claude-opus-5.5",
      "claude-opus", "claude-sonnet-5", "gpt-sol", "sol", "fable",
    ],
  },
  {
    id: "quick-opus55",
    quickId: "quick-opus55",
    mode: "smart",
    lane: "task",
    name: "Quick Opus 5.5 (Experimental Task Lane)",
    aliases: ["quick-opus55-think", "claude-opus-5-5-task", "opus-5-5-task"],
  },
  {
    id: "quick-advanced",
    quickId: "quick-advanced",
    mode: "advanced",
    name: "Quick Advanced",
    aliases: ["advanced", "gpt-max", "gpt_max"],
  },
];

export const BUILTIN_MODEL_VERIFIED_AT = "2026-11-23";

/**
 * Regex alias groups carried over from the main branch catalog so Codex CLI / GPT model
 * names keep routing to the same Quick tiers as before the merge.
 */
export const REGEX_MODEL_ALIASES: ReadonlyArray<{
  re: RegExp;
  definitionId: string;
  thinkDefinitionId?: string;
}> = [
  { re: /^(?:codex-mini(?:-[a-z0-9._-]+)?|gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?|gpt-4\.1-(?:mini|nano)(?:-\d{4}-\d{2}-\d{2})?)$/i, definitionId: "claude-haiku-5-5" },
  { re: /^gpt-5(?:\.\d+)?-(?:mini|nano)(?:-\d{4}-\d{2}-\d{2})?$/i, definitionId: "claude-haiku-5-5" },
  { re: /^(?:gpt-4o(?:-\d{4}-\d{2}-\d{2})?|gpt-4\.1(?:-\d{4}-\d{2}-\d{2})?|chatgpt-4o-latest)$/i, definitionId: "claude-sonnet-5-5", thinkDefinitionId: "claude-sonnet-5-5" },
  {
    re: /^(?:gpt-5(?:\.\d+)?-codex(?:-[a-z0-9._-]+)?|codex-latest|gpt-5(?:\.\d+)?(?:-\d{4}-\d{2}-\d{2}|-chat-latest|-pro)?|o3(?:-\d{4}-\d{2}-\d{2}|-mini|-pro)?|o4-mini(?:-\d{4}-\d{2}-\d{2})?)$/i,
    definitionId: "claude-opus-5-5",
    thinkDefinitionId: "claude-opus-5-5",
  },
  { re: /^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?(?:claude[-_. ]?)?opus[-_. ]?5[-_. ]?5(?:-\d{8})?$/i, definitionId: "claude-opus-5-5", thinkDefinitionId: "claude-opus-5-5" },
  // Claude Code 2.x alias families: `claude-opus-5`, `claude-fable-5-2` (Opus tier) and older
  // `claude-sonnet-4-x` names (Balanced tier) must never 404 on public routes.
  {
    re: /^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?(?:claude[-_. ]?)?(?:opus(?:[-_. ]?[45](?:[-_. ]?\d+)*)?|fable(?:[-_. ]?\d+(?:[-_. ]?\d+)*)?)(?:-\d{8})?$/i,
    definitionId: "claude-opus-5-5",
    thinkDefinitionId: "claude-opus-5-5",
  },
  {
    re: /^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?(?:claude[-_. ]?)?sonnet(?:[-_. ]?[45](?:[-_. ]?\d+)*)?(?:-\d{8})?$/i,
    definitionId: "claude-sonnet-5-5",
    thinkDefinitionId: "claude-sonnet-5-5",
  },
];
