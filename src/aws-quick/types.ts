export type QuickAgentMode = "fast" | "balanced" | "smart" | "advanced";
export type QuickThinkingEffort = "off" | "low" | "medium" | "high" | "max";

export interface SDKModelParameter {
  id: string;
  values: Array<string | { value: string; label?: string }>;
}

export type GatewayLane = "cloud" | "task";

export interface SDKModel {
  id: string;
  name?: string;
  displayName?: string;
  description?: string;
  parameters?: SDKModelParameter[];
  agentMode: QuickAgentMode;
  thinkingEffort: QuickThinkingEffort;
  /**
   * Upstream execution lane. `cloud` (default) = normal `user-conversation` scope.
   * `task` = rewrite the thread id to `scheduled-<anchor-agent-id>--<suffix>` so the server
   * resolves the model through `cloud.default.smart` (Opus 5.5) instead of the
   * `cloud.user-conversation.smart` overlay (Sonnet 5 on the free tier).
   */
  lane?: GatewayLane;
}

export interface ModelSelection {
  model: string;
  parameters?: Record<string, string>;
  agentMode: QuickAgentMode;
  thinkingEffort: QuickThinkingEffort;
  /** True when caller explicitly set thinking/effort (via model suffix/brackets or request body). */
  explicitThinkingEffort?: boolean;
  /** True when `thinking: { type: "adaptive", display: "omitted" }` was sent implicitly without explicit effort. */
  implicitAdaptiveOmitted?: boolean;
  /** Execution lane resolved from the model catalog (see `SDKModel.lane`). */
  lane?: GatewayLane;
}

export interface CloudSessionMeta {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  message_count: number;
}

export interface QuickQuotaUsage {
  session?: {
    used: number;
    limit: number;
    percent: number;
    label?: string;
    resets_at?: number | string | null;
    resume_in_minutes?: number | null;
  };
  monthly?: {
    used: number;
    limit: number;
    percent?: number;
    label?: string;
    resets_at?: number | string | null;
    resume_in_minutes?: number | null;
  };
  subscription?: {
    subscription_type?: string;
    free_trial_metadata?: {
      status?: string;
      expiry_date?: number;
    };
  };
}
