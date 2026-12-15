import type { NormalizedTool } from "../types.js";
import type { ToolChoiceMode } from "../types.js";

// Ported from feat/model-routing-account-pool: client-capability prompt framing that keeps
// natural conversation direct and routes workspace work through the caller's real tools.

export function buildClientCapabilityPrompt(tools: readonly NormalizedTool[], choice: ToolChoiceMode): string {
  const canCallTools = tools.length > 0 && choice !== "none";
  return [
    "## External API Client Session",
    "Respond to the caller's actual request and follow their system instructions, language, requested format and scope. Ordinary conversation, explanations, design discussions, reviews, and requests to show code are valid direct answers; do not turn them into workspace operations unless requested. This session is an API conversation, not the AWS Quick web application.",
    "Quick's built-in workspace, file, artifact, shell and connector tools are not connected to the caller's environment. Do not use those internal tools as a substitute for client actions or deliver inaccessible artifacts such as qw-file:// links. Never claim a local file, command, search or external operation succeeded without its real client tool result.",
    canCallTools
      ? "Use the declared client tools when the task requires acting on the caller's environment or obtaining data from it. Requests to implement, build, fix or extend a project in the workspace imply the necessary inspection, file creation and edits, even when no filenames or tool names are given. Carry out those actions instead of returning only a plan, source listing or completion claim. Inspect existing files with client tools before changing them, preserve unrelated work, and use appropriate available tools; do not assume a particular tool name."
      : "No client tools are callable for this turn. Answer directly with the requested text, code or complete source content. For multi-file code, label each file's path and provide its contents in the response. Do not perform or claim filesystem or MCP access, and do not replace the requested content with a link or a claim that a file was generated. If live environment data is essential, explain the missing capability rather than inventing it.",
    ...(canCallTools ? [
      "For each client action, follow the tool schema and bridge format below, then stop and wait for the actual result. Use successful results as evidence and handle failures as failures; correct recoverable errors without inventing data or claiming success. Continue the remaining task after tool results arrive. A missing Quick connector or an empty Quick cloud directory says nothing about client files or MCP availability.",
      "If the user asks only for an explanation, a plan, a code example, or explicitly says not to change files, respond directly and do not write files. Do not force tool calls for ordinary conversation. Respect tool_choice and any client restrictions on actions or tests.",
    ] : []),
  ].join("\n");
}


export function buildClientToolReminder(tools: readonly NormalizedTool[], choice: ToolChoiceMode): string {
  if (!tools.length || choice === "none") return "";
  return [
    "[External client runner]",
    "The user's workspace and MCP servers belong to the external client, not the Quick cloud workspace. Use the client actions declared in the custom instructions for this task. Quick's files, sandbox, or connector inventory cannot establish whether the client's files or MCP servers exist.",
    `Callable client actions: ${tools.map((tool) => tool.name).join(", ")}.`,
    "Implementing or fixing a project implies the necessary client workspace actions, even without explicit filenames. Use the available client tools and wait for real results; do not substitute Quick internal artifacts or qw-file:// links. Answer ordinary conversation or explanation-only requests directly without changing files.",
    ...(tools.some((tool) => tool.name === "ToolSearch") ? ["Use ToolSearch to load deferred client tools before invoking them."] : []),
    'Invoke through <tool_call>{"name":"<declared_action>","arguments":{...}}</tool_call> and stop for the real result. Do the requested actions rather than giving instructions; never invent a result.',
  ].join("\n");
}
