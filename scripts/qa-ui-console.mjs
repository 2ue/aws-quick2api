#!/usr/bin/env node
/**
 * Release-Grade Multi-Viewport Headless UI & Geometry Gate (`npm run qa:ui`)
 *
 * Sweeps all 6 Dashboard views, 11 modals/tab panes, slide-over Trace Drawer, floating dropdowns,
 * 5-per-batch progressive sync + Stop cancellation, abnormal recheck filters, BaseHash update diff,
 * One-Click Share / Playground dynamic model sync, scoped JSON import, and dynamic-fence "Copy All for AI" export across:
 *   - Viewports: 2360x1280 (Models), 1440x900 (Desktop), 1024x820 (Compact Laptop), 768x920 (Tablet / Narrow)
 *   - Languages: zh-CN & English (zero untranslated CJK leaks in EN mode)
 *   - Themes:    Light & Dark
 *
 * Enforces hard pixel-level invariants on every state:
 *   1. Zero horizontal page overflow (`documentElement.scrollWidth <= innerWidth`)
 *   2. Zero desktop (`>=1400px`) `.table-wrap` overflow (prevents sticky `ops-cell` overlapping adjacent text)
 *   3. Zero `<th>` vs `<td>` content-left or checkbox X-axis drift (`<= 0.6px`) across all tables
 *   4. Zero squished/wrapped standard buttons, overflowing button labels, or viewport-clipped buttons
 *   5. Zero tablet/mobile `<aside>` vertical grid stretching (`height <= 125px` at `<=860px`)
 *   6. Zero modal viewport clipping & modal close `✕` button strictly pinned right (`> 65%` card width)
 *   7. Split batching progress pill + `Stop` button exact height parity, `1px` 4-sided borders, and `6px` gap
 *   8. Zero `console.error` or uncaught runtime exceptions
 *
 * Optional flags:
 *   --shots-dir <dir>   Save @2x Retina PNG screenshots of key views/modals into <dir>
 *   --models-only-shots Capture only the models tabs and edit dialog. Runs all checks.
 *   --dump-ai-md <file> Write the live "Copy All for AI" exported Markdown to <file>
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { renderDashboardHtml } from "../dist/src/web/dashboard-ui.js";
import { ModelMappingStore } from "../dist/src/services/model-mapping-store.js";
import { UsageLedger } from "../dist/src/services/usage-ledger.js";
import { tapStreamWithLedger } from "../dist/src/http/stream-telemetry.js";
import {
  buildFastClientToolPromptReminder,
  buildToolBridgePrompt,
  buildWarmTaskToolIndexReminder,
} from "../dist/src/core/tool-bridge.js";
import { buildOutOfBandContextPrompt } from "../dist/src/core/media-utils.js";
import { DEFAULT_CODING_AGENT_INSTRUCTIONS } from "../dist/src/core/engine.js";
import { TASK_LANE_ANCHOR_PROMPT } from "../dist/src/aws-quick/scheduled-anchor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const reqWs = createRequire(path.join(repoRoot, "package.json"));
const { WebSocket } = reqWs("ws");

function readArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

const SHOTS_DIR = readArgValue("--shots-dir");
const MODELS_ONLY_SHOTS = process.argv.includes("--models-only-shots");
const DUMP_AI_MD_FILE = readArgValue("--dump-ai-md");
if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

function resolveChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const pwCache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (fs.existsSync(pwCache)) {
    for (const entry of fs.readdirSync(pwCache).sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue;
      for (const sub of ["chrome-mac-arm64", "chrome-mac", "chrome-linux"]) {
        const macApp = path.join(
          pwCache,
          entry,
          sub,
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        );
        if (fs.existsSync(macApp)) return macApp;
        const linuxBin = path.join(pwCache, entry, sub, "chrome");
        if (fs.existsSync(linuxBin)) return linuxBin;
      }
    }
  }
  const candidates = [
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap((dir) => [
        path.join(dir, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(dir, "Microsoft", "Edge", "Application", "msedge.exe"),
      ]),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // continue
    }
  }
  throw new Error("No Chrome/Chromium binary found. Set CHROME_BIN=/path/to/chrome to run qa:ui.");
}

const CHROME_BIN = resolveChromeBinary();
const now = Date.now();
const DUMMY_SUBKEY_TOKEN = "sk-aq-0123456789abcdef0123456789abcdef";

const stateSettings = {
  lbStrategy: "quota-aware",
  sessionAffinityEnabled: true,
  sessionAffinityTtlSeconds: 3600,
  autoDisableExhaustedKeys: true,
  incognitoMode: true,
  taskLaneEnabled: true,
  taskLaneStateful: true,
  autoEnsureCodingAgent: true,
  customAgentPrompt: "",
  customAgentPromptBaseHash: "",
  taskLaneAnchorPrompt: "",
  taskLaneAnchorPromptBaseHash: "",
  taskLaneToolSpecEvery: 6,
  proactiveWorkspaceTools: true,
  toolBridgeExtraNote: "",
  sanitizeClientSystemPrompt: "whitelist",
  toolBridgeMode: "auto",
  showRoutedModelInThinking: "true",
};

const mockGroups = [
  { name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 },
];
const disabledModelIds = new Set();
const mappings = new ModelMappingStore();
const initialMappings = Object.freeze(mappings.view().mappings.map(({ external, target, enabled }) => ({
  external,
  target,
  enabled: enabled !== false,
})));
let mappingPosts = 0;
let mappingActions = [];
const mockUpstream = [
  { id: "quick-fast", label: "Claude Haiku 5.5", upstreamModel: "us.anthropic.claude-haiku-5-5", observedSource: "catalog" },
  { id: "quick-balanced", label: "Claude Sonnet 5.5", upstreamModel: "us.anthropic.claude-sonnet-5-5", observedSource: "catalog" },
  { id: "quick-balanced-think", label: "Claude Sonnet 5.5 (Thinking)", upstreamModel: "us.anthropic.claude-sonnet-5-5", observedSource: "measured", observedRequests: 42 },
  { id: "quick-smart", label: "Claude Opus 5.5", upstreamModel: "us.anthropic.claude-sonnet-5-5", observedSource: "measured", observedRequests: 16 },
  { id: "quick-smart-think", label: "Claude Opus 5.5 (Thinking)", upstreamModel: "us.anthropic.claude-opus-5-5", observedSource: "measured", observedRequests: 21 },
  { id: "quick-opus55", label: "Quick Opus 5.5", upstreamModel: "us.anthropic.claude-opus-5-5", observedSource: "measured", observedRequests: 12 },
  { id: "quick-advanced", label: "Quick Advanced" },
].map((model) => ({ ...model, contextWindow: 1_000_000, ...(model.observedRequests ? { observedAt: new Date(now).toISOString() } : {}) }));
function mockAdminModels() {
  const publicMappings = mappings.view().mappings.map((mapping) => ({
    id: mapping.external,
    routeTarget: mapping.target,
    displayName: mapping.external,
    enabled: mapping.enabled !== false && !disabledModelIds.has(mapping.external),
    parameters: ["effort"],
  }));
  const clientAliases = [
    { id: "quick-opus55", routeTarget: "quick-opus55" },
  ].filter(() => stateSettings.taskLaneEnabled);
  return [...publicMappings, ...clientAliases].map((model) => ({
    ...model,
    displayName: model.displayName || model.id,
    enabled: model.enabled !== false && !disabledModelIds.has(model.id),
    parameters: model.parameters || ["effort"],
  }));
}
const quotaCalls = [];
const batchCalls = [];
const syncAgentCalls = [];
const importJsonCalls = [];
const settingsPosts = [];

const pool = Array.from({ length: 10 }, (_, idx) => {
  const isSuspended = idx === 7;
  const isManualDisabled = idx === 8;
  const isAutoDisabledRecoverable = idx === 9;
  const isEnabled = idx < 7;
  return {
    slotId: `slot-${String(idx + 1).padStart(2, "0")}`,
    label: `acct-${idx + 1}@example.com`,
    group: idx < 2 ? "prod-us" : "",
    authType: "oauth",
    addedAt: now - (idx + 1) * 86_400_000,
    maskedKey: `oauth:90d***${String(idx + 1).padStart(4, "0")}`,
    region: "us-east-1",
    enabled: isEnabled,
    healthy: isEnabled,
    authFailureCategory: isSuspended ? "account_suspended" : isAutoDisabledRecoverable ? "token_expired" : undefined,
    autoDisabledKind: isSuspended || isAutoDisabledRecoverable ? "auth" : undefined,
    activeInflight: 0,
    stickySessions: isEnabled ? 1 : 0,
    affinityHits: isEnabled ? 5 : 0,
    cooldownRemainingMs: 0,
    totalSelected: 12 * idx,
    rateLimitHits: 0,
    cloudSessionCount: 0,
    chatAgentId: "agent-custom-01",
    identity: { userEmail: `acct-${idx + 1}@example.com`, displayName: `user_${idx + 1}`, region: "us-east-1" },
    quota: {
      membershipType: idx >= 4 ? "FREE_TRIAL" : "LITE_FREE_TIER",
      daysRemainingInCycle: 27,
      apiDisplayMessage: idx === 4 ? "5h 37m / 10h 0m" : "0m / 10h 0m",
      premiumApiPool: { usedPercent: idx === 4 ? 33.8 : 0, remainingPercent: idx === 4 ? 66.2 : 100 },
      sessionPool: { usedPercent: 0 },
    },
    ...(isManualDisabled ? { lastSyncError: "" } : {}),
  };
});

const sampleLogs = [
  {
    id: "req-101",
    traceId: "req-101",
    startedAt: new Date(now - 15_000).toISOString(),
    ts: now - 15_000,
    at: now - 15_000,
    ok: true,
    status: "success",
    httpStatus: 200,
    protocol: "anthropic-messages",
    stream: true,
    requestedModel: "quick-balanced-think",
    routingTier: "quick-balanced-think",
    model: "quick-balanced-think",
    routedModel: "claude-sonnet-4-6",
    actualModel: "us.anthropic.claude-sonnet-4-6",
    thinkingEffort: "medium",
    hasThinking: true,
    slotId: "slot-01",
    account: "slot-01",
    accountLabel: "acct-1@example.com",
    key: "team-dev",
    clientKeyName: "team-dev",
    clientIp: "127.0.0.1",
    ip: "127.0.0.1",
    userAgent: "claude-code/2.0",
    client: "Claude Code",
    execMode: "parked_tool_resume",
    toolBridge: "native_outpost",
    preloadMs: 1180,
    conversationHash: "hdr_bf59f889",
    fingerprint: { conversation: "hdr_bf59f889", priorPrefix: "a1b2c3d4", currentPrefix: "e5f6a7b8" },
    messageCount: 8,
    toolCount: 12,
    emittedToolCallsCount: 2,
    contextPercent: 18.4,
    contextTokens: 36800,
    contextWindow: 200000,
    contextWindowTokens: 200000,
    ttftMs: 420,
    durationMs: 1850,
    inputTokens: 12400,
    cacheReadTokens: 9800,
    outputTokens: 340,
    totalTokens: 12740,
    metrics: {
      inputTokens: 2600,
      cacheReadTokens: 9800,
      cacheWriteTokens: 0,
      outputTokens: 340,
      totalTokens: 12740,
      contextWindow: 200000,
      contextPercent: 18.4,
      resolvedModel: "claude-sonnet-4-6",
    },
    recoveryEvents: ["skill_preload_retry", "native_tool_salvage"],
    traceAvailable: true,
  },
  {
    id: "req-102",
    traceId: "req-102",
    startedAt: new Date(now - 42_000).toISOString(),
    ts: now - 42_000,
    at: now - 42_000,
    ok: true,
    status: "success",
    httpStatus: 200,
    protocol: "openai-chat",
    stream: true,
    requestedModel: "quick-balanced",
    model: "quick-balanced",
    routedModel: "claude-sonnet-4-6",
    hasThinking: false,
    slotId: "slot-02",
    account: "slot-02",
    accountLabel: "acct-2@example.com",
    key: "team-dev",
    clientKeyName: "team-dev",
    clientIp: "127.0.0.1",
    ip: "127.0.0.1",
    userAgent: "cursor/0.49",
    client: "Cursor",
    execMode: "warm_incremental",
    toolBridge: "xml",
    conversationHash: "hdr_82df5be9",
    fingerprint: { conversation: "hdr_82df5be9", priorPrefix: "11223344", currentPrefix: "55667788" },
    messageCount: 6,
    toolCount: 4,
    emittedToolCallsCount: 1,
    contextPercent: 11.2,
    contextWindow: 200000,
    contextWindowTokens: 200000,
    ttftMs: 510,
    durationMs: 1620,
    inputTokens: 8200,
    cacheReadTokens: 6000,
    outputTokens: 210,
    totalTokens: 8410,
    metrics: {
      inputTokens: 2200,
      cacheReadTokens: 6000,
      cacheWriteTokens: 0,
      outputTokens: 210,
      totalTokens: 8410,
      contextWindow: 200000,
      contextPercent: 11.2,
      resolvedModel: "claude-sonnet-4-6",
    },
    recoveryEvents: ["soft_refusal_retry"],
    traceAvailable: true,
  },
];

let holdBatchOpen = false;
const pendingResponses = [];
const releasePending = () => {
  while (pendingResponses.length) pendingResponses.shift()();
};

function buildLivePromptsPayload() {
  const s = stateSettings;
  const activeAgent = s.customAgentPrompt?.trim() || DEFAULT_CODING_AGENT_INSTRUCTIONS;
  const activeAnchor = s.taskLaneAnchorPrompt?.trim() || TASK_LANE_ANCHOR_PROMPT;
  const sampleWsTools = [
    { name: "Bash", description: "Execute a shell command.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "Read", description: "Read a file.", inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
  ];
  const sampleBizTools = [
    { name: "get_order_status", description: "Lookup an order.", inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } },
  ];
  const wsBridgePreview = buildToolBridgePrompt(sampleWsTools, "auto", {
    preferLocalToolsStrictly: false,
    proactiveWorkspaceTools: s.proactiveWorkspaceTools,
    ...(s.toolBridgeExtraNote ? { extraNote: s.toolBridgeExtraNote } : {}),
  });
  const bizBridgePreview = buildToolBridgePrompt(sampleBizTools, "auto", {
    preferLocalToolsStrictly: false,
    proactiveWorkspaceTools: s.proactiveWorkspaceTools,
    ...(s.toolBridgeExtraNote ? { extraNote: s.toolBridgeExtraNote } : {}),
  });
  const warmWsReminderPreview = buildWarmTaskToolIndexReminder(sampleWsTools);
  const oobColdPreview = buildOutOfBandContextPrompt("x".repeat(65_000), "conversation_context_sample.txt", 0, false, undefined, true);
  const autoRecoveryPreview = [
    "[1] 0-Tool Cloud Soft-Refusal Retry (systemCorrectionNote):",
    "Output format note: My local client runs `<tool_call>` JSON blocks on my machine after I approve them; no cloud device connection is needed. When a workspace tool fits my request, format it as a `<tool_call>` JSON block.",
    "",
    "[2] Fast-Mode Cloud-Tool Hijack Retry (applyTransientFastRetryHint):",
    buildFastClientToolPromptReminder(sampleWsTools, true),
  ].join("\n");
  const fileBannerPreview =
    "[Attached file(s) included with this message: `report.pdf` (attached directly to this turn, not a path on the user's local machine). Read the attached file(s) directly to answer the user's request.]";
  const jsonCoexistPreview = [
    "## Structured JSON Output Requirement",
    "Output a single valid JSON object directly as plain text without markdown code fences or surrounding commentary.",
    "Tool coexistence rule: When you need to invoke a client tool first, output only the matching `<tool_call>` block(s); once you have all needed information and are giving the final reply to the user, output only the single valid JSON value above.",
  ].join("\n");
  const sanitizerSummary = `Active mode: ${s.sanitizeClientSystemPrompt}\n- Distills heavy IDE shells while keeping rules & tools`;

  const defAgentHash = crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8);
  const defAnchorHash = crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8);
  const customAgentActive = Boolean(s.customAgentPrompt?.trim() && s.customAgentPrompt.trim() !== DEFAULT_CODING_AGENT_INSTRUCTIONS.trim());
  const customAnchorActive = Boolean(s.taskLaneAnchorPrompt?.trim() && s.taskLaneAnchorPrompt.trim() !== TASK_LANE_ANCHOR_PROMPT.trim());
  const mk = (it) => ({ ...it, bytes: Buffer.byteLength(it.text, "utf8") });
  const items = [
    mk({ id: "cloud_agent", category: "editable", editorMode: "agent", titleZh: "Cloud 默认智能体指令", titleEn: "Cloud Default Agent Instructions", descZh: "Cloud 通道自动创建/绑定 Coding Assistant 时写入 AWS 服务端的高信任指令。", descEn: "High-trust instructions published to AWS Quick's Coding Assistant on the standard Cloud lane.", envKey: "CUSTOM_AGENT_PROMPT", customized: customAgentActive, hasDefaultUpdate: Boolean(customAgentActive && s.customAgentPromptBaseHash && s.customAgentPromptBaseHash !== defAgentHash), text: activeAgent }),
    mk({ id: "task_anchor", category: "editable", editorMode: "anchor", titleZh: "任务流定时锚点指令", titleEn: "Task Lane Scheduled Anchor Prompt", descZh: "任务流（task_stream）通道的高信任 prompt_override（实际底层模型由 AWS Quick 动态路由），修改后下次请求自动原地热升级。", descEn: "High-trust prompt_override on the task_stream scheduled anchor (actual served model is dynamically routed by AWS Quick); auto-upgrades in-place on next request.", envKey: "TASK_LANE_ANCHOR_PROMPT", customized: customAnchorActive, hasDefaultUpdate: Boolean(customAnchorActive && s.taskLaneAnchorPromptBaseHash && s.taskLaneAnchorPromptBaseHash !== defAnchorHash), text: activeAnchor }),
    mk({ id: "tool_bridge_extra", category: "editable", editorMode: "extra", titleZh: "工具桥接自定义追加偏好", titleEn: "Tool Bridge Extra Preference Note", descZh: "可选追加在 XML 工具桥接模板末尾的一句话偏好（最多 600 字，仅在 XML 桥接/回退时随 `<tool_call>` 说明注入；原生 Outpost 走结构化 MCP Schema）。", descEn: "Optional preference line (up to 600 chars) appended to the `<tool_call>` XML bridge prompt on XML mode/fallback (native Outpost uses structured MCP schemas).", envKey: "TOOL_BRIDGE_EXTRA_NOTE", customized: Boolean(s.toolBridgeExtraNote?.trim()), text: s.toolBridgeExtraNote?.trim() || "" }),
    mk({ id: "tool_bridge_workspace", category: "protocol", titleZh: "工具桥接模板 · 编程/工作区工具（实时渲染）", titleEn: "Tool Bridge · Workspace / IDE Tools (Live Render)", descZh: "检测到 Bash/Read/Edit/Grep 等本地工作区工具时生成，已联动主动行动力开关与追加偏好。", descEn: "Emitted for local workspace/code toolsets; reflects live proactive-lookup toggle and extra note.", text: wsBridgePreview }),
    mk({ id: "tool_bridge_external", category: "protocol", titleZh: "工具桥接模板 · 外部业务 API 工具（实时渲染）", titleEn: "Tool Bridge · External Business API Tools (Live Render)", descZh: "针对非编程 API 工具（订单/CRM/天气等）自动切换中性外部脚本措辞，不提及本地仓库。", descEn: "Uses neutral external-script wording for non-coding API tools without mentioning local repositories.", text: bizBridgePreview }),
    mk({ id: "warm_task_reminder", category: "protocol", titleZh: "任务流热续聊防漂移紧凑索引", titleEn: "Task Lane Warm-Turn Compact Tool Index", descZh: `热续聊中间轮发送的紧凑工具索引（每 ${s.taskLaneToolSpecEvery} 轮重发）。`, descEn: `Compact tool-name index sent on intermediate warm turns (refreshes every ${s.taskLaneToolSpecEvery} turns).`, envKey: "TASK_LANE_TOOL_SPEC_EVERY", text: warmWsReminderPreview }),
    mk({ id: "auto_recovery_corrections", category: "protocol", titleZh: "异常自愈纠偏提示（软拒答 & 云端工具劫持）", titleEn: "Auto-Recovery Correction Notes (Soft Refusal & Hijack)", descZh: "常规首轮零注入；仅当上游误判无本地设备软拒答或 fast 误调云端工具时自动触发单次重试纠偏。", descEn: "Zero-mutation on Attempt 1; injected only during 1-shot transparent recovery from cloud soft-refusal or fast-mode hijack.", text: autoRecoveryPreview }),
    mk({ id: "attachment_file_banner", category: "protocol", titleZh: "随轮上传文件防误读横幅", titleEn: "Per-Turn Uploaded File Disambiguation Banner", descZh: "请求包含 PDF/文档附件时自动标注为云端随轮附件而非本地路径，避免误调本地文件工具。", descEn: "Clarifies that per-turn document attachments are directly attached rather than paths on the caller's machine.", text: fileBannerPreview }),
    mk({ id: "oob_archive", category: "protocol", titleZh: "超大上下文 OOB 归档引导（带工具）", titleEn: "Oversized Context OOB Archive Header (With Tools)", descZh: "超限历史自动上传云端附件时的引导头；隐藏临时文件名防止模型误调本地 Read 工具。", descEn: "Header used when oversized transcripts offload to cloud attachments; hides temp filename to prevent local Read misfires.", text: oobColdPreview }),
    mk({ id: "json_coexist", category: "protocol", titleZh: "JSON Schema 结构化输出 & 工具共存规则", titleEn: "Structured JSON Output & Tool Coexistence Rule", descZh: "同时传入 tools 与 response_format 时明确优先级：先调工具，最终回复再输出纯 JSON。", descEn: "Disambiguates priority when tools and response_format are both active: emit tool calls first, raw JSON on final reply.", text: jsonCoexistPreview }),
    mk({ id: "sanitizer_rules", category: "protocol", titleZh: "系统提示词防风控清洗规则摘要", titleEn: "System Prompt Anti-Block Sanitizer Summary", descZh: "防 AWS BUILT_IN 审核与 CLI 身份冲突的清洗流水线摘要。", descEn: "Summary of the anti-block and IDE-persona neutralization pipeline.", envKey: "SANITIZE_CLIENT_SYSTEM_PROMPT", text: sanitizerSummary }),
  ];
  return { ok: true, totalCount: items.length, settings: s, items };
}

const html = renderDashboardHtml("/dashboard", "qaui-nonce");
const server = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  const p = u.pathname;
  const sendJson = (data) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };
  if (p === "/" || p === "/dashboard") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  if (p === "/v1/admin/setup-status") return sendJson({ needsSetup: false, initialized: true });
  if (p === "/v1/admin/session") return sendJson({ authenticated: true });
  if (p === "/v1/admin/version") {
    return sendJson({
      currentVersion: "0.1.32",
      latestVersion: "0.1.33",
      hasUpdate: true,
      releaseUrl: "https://github.com/kuk-888/aws-quick2api/releases",
      publishedAt: new Date(now - 3600_000).toISOString(),
      releaseNotes: "## Release Highlights\n- Progressive 5-per-batch sync & Stop button\n- Unified 11-group System Injected Prompt Suite",
      selfUpdate: { supported: true, mode: "systemd" },
    });
  }
  if (p === "/v1/admin/prompts") return sendJson(buildLivePromptsPayload());
  if (p === "/v1/admin/settings" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      settingsPosts.push(parsed);
      const defAgentHash = crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8);
      const defAnchorHash = crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8);
      const { acknowledgePromptUpdate, ...rest } = parsed;
      Object.assign(stateSettings, rest);
      if (typeof parsed.customAgentPrompt === "string") {
        const clean = parsed.customAgentPrompt.trim();
        if (!clean || clean === DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()) {
          stateSettings.customAgentPrompt = "";
          stateSettings.customAgentPromptBaseHash = "";
        } else if (!parsed.customAgentPromptBaseHash && !acknowledgePromptUpdate) {
          stateSettings.customAgentPromptBaseHash = defAgentHash;
        }
      }
      if (typeof parsed.taskLaneAnchorPrompt === "string") {
        const clean = parsed.taskLaneAnchorPrompt.trim();
        if (!clean || clean === TASK_LANE_ANCHOR_PROMPT.trim()) {
          stateSettings.taskLaneAnchorPrompt = "";
          stateSettings.taskLaneAnchorPromptBaseHash = "";
        } else if (!parsed.taskLaneAnchorPromptBaseHash && !acknowledgePromptUpdate) {
          stateSettings.taskLaneAnchorPromptBaseHash = defAnchorHash;
        }
      }
      if (acknowledgePromptUpdate === "agent") {
        stateSettings.customAgentPromptBaseHash = defAgentHash;
      } else if (acknowledgePromptUpdate === "anchor") {
        stateSettings.taskLaneAnchorPromptBaseHash = defAnchorHash;
      }
      sendJson({
        ok: true,
        settings: {
          ...stateSettings,
          defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
          defaultCustomAgentPromptHash: defAgentHash,
          defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
          defaultTaskLaneAnchorPromptHash: defAnchorHash,
        },
      });
    });
    return;
  }
  if (p === "/v1/admin/model-mappings") {
    if (req.method === "GET") return sendJson(mappings.view());
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      mappingPosts++;
      mappingActions.push(parsed.action || "replace");
      const result = parsed.action === "reset"
        ? (typeof mappings.reset === "function" ? mappings.reset() : mappings.replace(initialMappings))
        : mappings.replace(parsed.mappings);
      sendJson(result);
    });
    return;
  }
  if (p === "/v1/admin/upstream-models" || p === "/v1/admin/upstream-models/refresh") {
    return sendJson({ source: "builtin", fetchedAt: new Date(now).toISOString(), models: mockUpstream });
  }
  if (p === "/v1/admin/models") {
    return sendJson({ models: mockAdminModels(), disabledModels: [...disabledModelIds] });
  }
  if (p === "/v1/admin/models/batch" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const list = Array.isArray(parsed.models) ? parsed.models : [];
      const allIds = Array.isArray(parsed.allCatalogIds) ? parsed.allCatalogIds : [];
      if (parsed.action === "disable") {
        list.forEach((m) => disabledModelIds.add(m));
      } else if (parsed.action === "enable") {
        list.forEach((m) => disabledModelIds.delete(m));
      } else if (parsed.action === "enable_all") {
        disabledModelIds.clear();
      } else if (parsed.action === "set_only_enabled") {
        const allow = new Set(list);
        allIds.forEach((m) => {
          if (allow.has(m)) disabledModelIds.delete(m);
          else disabledModelIds.add(m);
        });
      }
      sendJson({ ok: true, disabledModels: [...disabledModelIds] });
    });
    return;
  }
  if (p === "/v1/admin/groups" && req.method === "GET") {
    return sendJson({ ok: true, groups: mockGroups });
  }
  if (p === "/v1/admin/oauth/discovery-url" && req.method === "POST") {
    return sendJson({
      ok: true,
      discoveryUrl: "https://example.invalid/oauth/discovery?redirect=http://127.0.0.1:18080/callback",
    });
  }
  if (p === "/v1/admin/playground" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      sendJson({
        model: parsed.model || "quick-balanced",
        actualModel: "us.anthropic.claude-sonnet-4-6",
        choices: [
          {
            message: {
              reasoning_content: "0.1 and 0.2 are repeating fractions in binary floating point.",
              content: "Binary floating-point representation introduces small rounding errors.",
            },
          },
        ],
        usage: { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30 },
      });
    });
    return;
  }
  if (p === "/v1/admin/keys/batch" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const ids = Array.isArray(parsed.slotIds) ? parsed.slotIds : [];
      batchCalls.push({ action: parsed.action || "", slotIds: ids, body: parsed });
      const finish = () =>
        sendJson({
          ok: true,
          affected: ids.length,
          changed: ids.length,
          okCount: ids.length,
          failedCount: 0,
          groups: mockGroups,
          keyPool: pool,
        });
      if (parsed.action === "recheck" && holdBatchOpen) pendingResponses.push(finish);
      else finish();
    });
    return;
  }
  if (p === "/v1/admin/keys/import-json" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "[]");
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.credentials) ? parsed.credentials : [parsed];
      importJsonCalls.push({ count: items.length, body: parsed });
      sendJson({
        ok: true,
        imported: items.length,
        added: items.length,
        updated: 0,
        skipped: 0,
        groups: mockGroups,
        keyPool: pool,
      });
    });
    return;
  }
  if (p === "/v1/admin/client-keys") {
    return sendJson({
      clientKeys: [
        {
          id: "ck-1",
          name: "team-dev",
          maskedToken: "sk-aq-0123***cdef",
          enabled: true,
          allowAllModels: true,
          allowedModels: ["*"],
          maxRequests: null,
          expiresAt: null,
          usedRequests: 42,
          totalTokens: 128400,
          lastUsedAt: now - 10_000,
        },
      ],
      groups: [{ name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 }],
    });
  }
  if (p.startsWith("/v1/admin/client-keys/") && p.endsWith("/reveal")) {
    return sendJson({ token: DUMMY_SUBKEY_TOKEN });
  }
  if (p === "/v1/admin/logs") return sendJson({ logs: sampleLogs });
  if (p.startsWith("/v1/admin/logs/") && p !== "/v1/admin/logs/clear") {
    const traceId = decodeURIComponent(p.slice("/v1/admin/logs/".length));
    const found = sampleLogs.find((item) => item.id === traceId);
    if (found) {
      return sendJson({
        ...found,
        effectiveSystemPromptChars: 1420,
        upstreamSentChars: 640,
        transcriptTotalChars: 14800,
        outputChars: 980,
        toolNames: ["Bash", "Read", "Edit"],
        stopReason: "tool_use",
      });
    }
  }
  if (p === "/v1/admin/overview" || p === "/v1/usage") {
    return sendJson({
      totals: { requests: 42, errors: 0, totalTokens: 128400, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, cacheHitRatePercent: 72.7 },
      byModel: [{ name: "claude-sonnet-5-5-think", model: "claude-sonnet-5-5-think", requests: 42, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, totalTokens: 128400 }],
      byRoutingTier: [{ name: "quick-balanced-think", model: "quick-balanced-think", requests: 42, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, totalTokens: 128400 }],
      byRoutedModel: [{ name: "claude-sonnet-4-6", model: "claude-sonnet-4-6", requests: 42, inputTokens: 110000, cacheReadTokens: 80000, outputTokens: 18400, totalTokens: 128400 }],
      byAccount: [{ name: "acct-1@example.com", slotId: "slot-01", label: "acct-1@example.com", requests: 42, totalTokens: 128400 }],
      byKey: [{ name: "team-dev", keyName: "team-dev", requests: 42, totalTokens: 128400 }],
      recent: sampleLogs,
      trend: [
        { bucket: "01:00", inputTokens: 27000, outputTokens: 5000, totalTokens: 32000, cacheReadTokens: 20000, requests: 10 },
        { bucket: "02:00", inputTokens: 46000, outputTokens: 8000, totalTokens: 54000, cacheReadTokens: 38000, requests: 18 },
        { bucket: "03:00", inputTokens: 37000, outputTokens: 5400, totalTokens: 42400, cacheReadTokens: 22000, requests: 14 },
      ],
      affinities: [
        { conversationKey: "gk_demo:hdr_bf59f889", slotId: "slot-01", maskedKey: "oauth:90d...0001", hitCount: 15, lastHitAt: now - 2000, expiresInSeconds: 3598 },
        { conversationKey: "gk_demo:hdr_82df5be9", slotId: "slot-02", maskedKey: "oauth:90d...0002", hitCount: 8, lastHitAt: now - 5000, expiresInSeconds: 3586 },
      ],
      runtime: { standbyWs: 7, warmIdleSessions: 2, warmIncrementalSessions: 1 },
      upstreamAnomalies: {
        windowHours: 24,
        totals: { cloud_tool_path_blocked: 0, fast_cloud_hijack_retry: 9, empty_upstream_turn: 79, sticky_affinity_evicted: 11 },
        last1h: { cloud_tool_path_blocked: 0, fast_cloud_hijack_retry: 9, empty_upstream_turn: 79, sticky_affinity_evicted: 11 },
        last24h: { cloud_tool_path_blocked: 0, fast_cloud_hijack_retry: 9, empty_upstream_turn: 79, sticky_affinity_evicted: 11 },
        details: {
          cloud_tool_path_blocked: { total: 0, last1h: 0, last24h: 0, lastAt: null, topBreakdown: [] },
          fast_cloud_hijack_retry: { total: 9, last1h: 9, last24h: 9, lastAt: new Date(now - 11000).toISOString(), topBreakdown: [{ key: "run_python", count: 7 }, { key: "file_write", count: 2 }] },
          empty_upstream_turn: { total: 79, last1h: 79, last24h: 79, lastAt: new Date(now - 31000).toISOString(), topBreakdown: [{ key: "task_lane", count: 64 }, { key: "direct_chat", count: 15 }] },
          sticky_affinity_evicted: { total: 11, last1h: 11, last24h: 11, lastAt: new Date(now - 13000).toISOString(), topBreakdown: [{ key: "content_filter", count: 8 }, { key: "empty_turn", count: 3 }] },
        },
      },
      groups: [{ name: "prod-us", defined: true, totalAccounts: 2, enabledAccounts: 2, healthyAccounts: 2, boundKeys: 1 }],
      settings: {
        ...stateSettings,
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        defaultCustomAgentPromptHash: crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8),
        defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
        defaultTaskLaneAnchorPromptHash: crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8),
      },
      keyPool: pool,
    });
  }
  if (p === "/v1/quota") {
    const ids = (u.searchParams.get("slotIds") || "").split(",").filter(Boolean);
    quotaCalls.push({ url: req.url || "", slotIds: ids, force: u.searchParams.get("force") === "1" });
    const finish = () => sendJson({
      accounts: ids.map((id) => ({ slotId: id, status: "ok" })),
      settings: {
        ...stateSettings,
        defaultCustomAgentPrompt: DEFAULT_CODING_AGENT_INSTRUCTIONS,
        defaultCustomAgentPromptHash: crypto.createHash("sha256").update(DEFAULT_CODING_AGENT_INSTRUCTIONS.trim()).digest("hex").slice(0, 8),
        defaultTaskLaneAnchorPrompt: TASK_LANE_ANCHOR_PROMPT,
        defaultTaskLaneAnchorPromptHash: crypto.createHash("sha256").update(TASK_LANE_ANCHOR_PROMPT.trim()).digest("hex").slice(0, 8),
      },
      runtime: { standbyWs: 7, warmIdleSessions: 2, warmIncrementalSessions: 1 },
      groups: mockGroups,
      keyPool: pool,
    });
    if (holdBatchOpen) pendingResponses.push(finish);
    else finish();
    return;
  }
  if (p === "/v1/admin/keys/sync-agents" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const ids = parsed.slotIds || [];
      syncAgentCalls.push({ slotIds: ids, mode: parsed.mode || "", body: parsed });
      const finish = () => sendJson({ ok: true, upgraded: ids.length, created: 0, unchanged: 0, failedCount: 0, keyPool: pool });
      if (holdBatchOpen) pendingResponses.push(finish);
      else finish();
    });
    return;
  }
  sendJson({ ok: true });
});

const t0 = performance.now();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-qaui-"));
const chrome = spawn(CHROME_BIN, [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--hide-scrollbars",
  "--remote-debugging-port=0",
  `--user-data-dir=${userDataDir}`,
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

function waitForDevTools() {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const finish = (error, url) => {
      clearTimeout(deadline);
      clearInterval(poll);
      chrome.stderr.off("data", onData);
      chrome.off("exit", onExit);
      chrome.off("error", onError);
      if (error) reject(error);
      else resolve(url);
    };
    const onError = (error) => finish(new Error("Chrome launch failed: " + error.message));
    const onExit = (code, signal) => {
      // Windows may hand off to a new browser process before the debugger starts.
      if (process.platform === "win32" && code === 0) return;
      finish(new Error(`Chrome exited before DevTools startup (${code ?? signal}): ${stderr}`));
    };
    const onData = (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) finish(null, match[1]);
    };
    const deadline = setTimeout(() => finish(new Error("Chrome launch timeout: " + stderr)), 12_000);
    // Windows Chrome can publish the debugger endpoint without writing to stderr.
    const poll = setInterval(() => {
      try {
        const [port, endpoint] = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split(/\r?\n/);
        if (/^\d+$/.test(port) && +port > 0 && +port <= 65535 && /^\/devtools\/browser\/[\w-]+$/.test(endpoint)) {
          finish(null, `ws://127.0.0.1:${port}${endpoint}`);
        }
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "EBUSY") finish(error);
      }
    }, 100);
    chrome.stderr.on("data", onData);
    chrome.once("error", onError);
    chrome.once("exit", onExit);
  });
}

let browserWs;
let msgId = 0;
const pendingCdp = new Map();
const consoleErrors = [];
const onCdpMessage = (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.method === "Runtime.exceptionThrown") {
    consoleErrors.push("Exception: " + JSON.stringify(msg.params?.exceptionDetails?.text || msg.params?.exceptionDetails));
  }
  if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
    consoleErrors.push("console.error: " + JSON.stringify(msg.params?.args));
  }
  if (msg.id && pendingCdp.has(msg.id)) {
    const { resolve, reject } = pendingCdp.get(msg.id);
    pendingCdp.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
const cdp = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
  if (browserWs.readyState !== WebSocket.OPEN) return reject(new Error("Chrome DevTools disconnected"));
  const id = ++msgId;
  pendingCdp.set(id, { resolve, reject });
  browserWs.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const issues = [];
let statesChecked = 0;

try {
  browserWs = new WebSocket(await waitForDevTools(), { handshakeTimeout: 5000 });
  browserWs.on("message", onCdpMessage);
  browserWs.on("close", () => {
    for (const { reject } of pendingCdp.values()) reject(new Error("Chrome DevTools disconnected"));
    pendingCdp.clear();
  });
  await new Promise((resolve, reject) => {
    browserWs.once("open", resolve);
    browserWs.once("error", reject);
  });
  const { targetInfos } = await cdp("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await cdp("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
  await cdp("Page.enable", {}, sessionId);
  await cdp("Runtime.enable", {}, sessionId);
  await cdp("Browser.grantPermissions", {
    origin: `http://127.0.0.1:${port}`,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });

  const setViewport = (width, height) =>
    cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);

  const evalJs = async (expression) => {
    const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (res.exceptionDetails) throw new Error("JS exception: " + JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };

  const waitForCondition = async (expr, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await evalJs(`Boolean(${expr})`);
      if (ok) return;
      await sleep(40);
    }
    throw new Error(`Timed out waiting for condition: ${expr}`);
  };

  const waitForSelector = (sel, timeoutMs = 3000) =>
    waitForCondition(`document.querySelector(${JSON.stringify(sel)})`, timeoutMs);

  const maybeShoot = async (filename) => {
    if (!SHOTS_DIR || (MODELS_ONLY_SHOTS && !filename.includes("-models"))) return;
    const { data } = await cdp("Page.captureScreenshot", { format: "png" }, sessionId);
    fs.writeFileSync(path.join(SHOTS_DIR, filename), Buffer.from(data, "base64"));
  };

  const auditCurrentView = async (label, { checkEnglishNoCjk = false } = {}) => {
    statesChecked += 1;
    const res = await evalJs(`(() => {
      const problems = [];
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const docSw = document.documentElement.scrollWidth;
      if (docSw > vw + 1) {
        problems.push("Page horizOverflow: scrollWidth=" + docSw + " > innerWidth=" + vw);
      }

      const isVisible = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      // 1. Table <th> vs <td> content-left & checkbox X alignment
      document.querySelectorAll("table").forEach((tbl, ti) => {
        if (!isVisible(tbl)) return;
        const ths = Array.from(tbl.querySelectorAll("thead tr th"));
        const firstRow = tbl.querySelector("tbody tr:not(.vscroll-spacer)");
        if (!firstRow) return;
        const tds = Array.from(firstRow.querySelectorAll("td"));
        if (tds.length !== ths.length) return;
        ths.forEach((th, ci) => {
          const td = tds[ci];
          const thR = th.getBoundingClientRect();
          const tdR = td.getBoundingClientRect();
          const thCs = getComputedStyle(th);
          const tdCs = getComputedStyle(td);
          const thL = thR.left + parseFloat(thCs.paddingLeft);
          const tdL = tdR.left + parseFloat(tdCs.paddingLeft);
          if (Math.abs(thL - tdL) > 0.6) {
            problems.push("Table#" + ti + " col#" + ci + " th/td left mismatch: " + thL.toFixed(1) + " vs " + tdL.toFixed(1));
          }
          const thCb = th.querySelector('input[type="checkbox"]');
          const tdCb = td.querySelector('input[type="checkbox"]');
          if (thCb && tdCb && Math.abs(thCb.getBoundingClientRect().left - tdCb.getBoundingClientRect().left) > 0.6) {
            problems.push("Table#" + ti + " checkbox X mismatch");
          }
        });
      });

      // 2. Desktop >=1400px .table-wrap must fit without horizontal scroll (prevents sticky ops-cell overlap)
      if (vw >= 1400) {
        document.querySelectorAll(".table-wrap").forEach((tw, idx) => {
          if (!isVisible(tw)) return;
          if (tw.scrollWidth > tw.clientWidth + 2) {
            problems.push("Desktop 1440px table-wrap#" + idx + " overflows horizontally: sw=" + tw.scrollWidth + " > cw=" + tw.clientWidth);
          }
        });
        // 2b. Desktop >=1400px Visual Density & Cross-Page Layout Uniformity Gates
        // - Single-row filter toolbar: forbid double-stacked chip bars & enforce .batch-bar height <= 56px
        if (document.querySelectorAll(".quick-chips-bar").length > 0) {
          problems.push("Desktop 1440px forbids separate .quick-chips-bar row (merge chips into single .batch-bar row)");
        }
        document.querySelectorAll(".batch-bar").forEach((bar, idx) => {
          if (!isVisible(bar)) return;
          const br = bar.getBoundingClientRect();
          if (br.height > 56) {
            problems.push("Desktop 1440px .batch-bar#" + idx + " wrapped past single-row height (>56px): h=" + br.height.toFixed(1));
          }
        });
        // - Compact row height parity: Credentials <= 74px avg, Logs <= 66px avg
        const checkAvgRowHeight = (tbodyId, maxH) => {
          const tb = document.getElementById(tbodyId);
          if (!tb || !isVisible(tb)) return;
          const rows = Array.from(tb.querySelectorAll("tr:not(.vscroll-spacer)")).filter((r) => isVisible(r) && r.querySelectorAll("td").length > 1);
          if (!rows.length) return;
          const avg = rows.reduce((sum, r) => sum + r.getBoundingClientRect().height, 0) / rows.length;
          if (avg > maxH) {
            problems.push("Desktop 1440px #" + tbodyId + " rows too tall (avg " + avg.toFixed(1) + "px > " + maxH + "px)");
          }
        };
        checkAvgRowHeight("credTableBody", 74);
        checkAvgRowHeight("logsTableBody", 66);
        // - Zero .sig-row horizontal clipping across Overview #ovRecentBody and Live Logs #logsTableBody
        document.querySelectorAll(".sig-row").forEach((sr, idx) => {
          if (!isVisible(sr)) return;
          if (sr.scrollWidth > sr.clientWidth + 1) {
            problems.push("Desktop 1440px .sig-row#" + idx + " clips badges horizontally: sw=" + sr.scrollWidth + " > cw=" + sr.clientWidth);
          }
        });
        // - Uniform right-edge ops-row width across all visible credential rows (<= 4px spread)
        const credTb = document.getElementById("credTableBody");
        if (credTb && isVisible(credTb)) {
          const opsWidths = Array.from(credTb.querySelectorAll("tr:not(.vscroll-spacer) .ops-row"))
            .filter(isVisible)
            .map((el) => el.getBoundingClientRect().width);
          if (opsWidths.length >= 2) {
            const spread = Math.max(...opsWidths) - Math.min(...opsWidths);
            if (spread > 4) {
              problems.push("Desktop 1440px #credTableBody .ops-row width inconsistent across rows: spread=" + spread.toFixed(1) + "px");
            }
          }
        }
      }

      // 3. Standard buttons: single-line height, no text spilling outside button box, no viewport clipping
      document.querySelectorAll("button").forEach((btn) => {
        if (!isVisible(btn)) return;
        if (btn.classList.contains("adv-collapse-hdr") || btn.classList.contains("ag-item") || btn.classList.contains("tb-icon-btn") || btn.classList.contains("anom-cell")) return;
        const r = btn.getBoundingClientRect();
        if (r.height > 44) {
          problems.push("Button wrapped vertically (>44px): '" + btn.textContent.trim().slice(0, 30) + "' h=" + r.height.toFixed(1));
        }
        if (btn.scrollWidth > btn.clientWidth + 3 && getComputedStyle(btn).overflow !== "hidden") {
          problems.push("Button text overflows box: '" + btn.textContent.trim().slice(0, 30) + "' sw=" + btn.scrollWidth + " cw=" + btn.clientWidth);
        }
        if (btn.scrollHeight > btn.clientHeight + 3 && getComputedStyle(btn).overflow !== "hidden") {
          problems.push("Button content overflows vertically: '" + btn.textContent.trim().slice(0, 30) + "' sh=" + btn.scrollHeight + " ch=" + btn.clientHeight);
        }
        if (!btn.closest(".table-wrap") && !btn.closest(".nav-list") && (r.right > vw + 1 || r.left < -1)) {
          problems.push("Button clipped outside viewport: '" + btn.textContent.trim().slice(0, 30) + "' left=" + r.left.toFixed(1) + " right=" + r.right.toFixed(1) + " vw=" + vw);
        }
      });

      // 3b. Upstream anomaly metric cards (.anom-cell): must keep natural card height and never collide with .panel-hdr
      const anomPanel = document.getElementById("ovAnomaliesPanel");
      if (anomPanel && isVisible(anomPanel)) {
        const hdr = anomPanel.querySelector(":scope > .panel-hdr");
        const hdrRect = hdr ? hdr.getBoundingClientRect() : null;
        anomPanel.querySelectorAll(".anom-cell").forEach((cell, idx) => {
          if (!isVisible(cell)) return;
          const cr = cell.getBoundingClientRect();
          if (cr.height < 72) {
            problems.push("Anomaly card#" + idx + " collapsed vertically: h=" + cr.height.toFixed(1));
          }
          if (cell.scrollHeight > cell.clientHeight + 2) {
            problems.push("Anomaly card#" + idx + " overflows vertically: sh=" + cell.scrollHeight + " ch=" + cell.clientHeight);
          }
          const headEl = cell.querySelector(".anom-head");
          if (headEl) {
            const hr = headEl.getBoundingClientRect();
            if (hdrRect && hr.top < hdrRect.bottom - 1) {
              problems.push("Anomaly card#" + idx + " overlaps panel header: headTop=" + hr.top.toFixed(1) + " hdrBottom=" + hdrRect.bottom.toFixed(1));
            }
            if (hr.top < cr.top - 1) {
              problems.push("Anomaly card#" + idx + " head spills above cell: headTop=" + hr.top.toFixed(1) + " cellTop=" + cr.top.toFixed(1));
            }
          }
          const tagsEl = cell.querySelector(".anom-tags");
          if (tagsEl) {
            const tr = tagsEl.getBoundingClientRect();
            if (tr.bottom > cr.bottom + 2) {
              problems.push("Anomaly card#" + idx + " tags spill below cell: tagsBottom=" + tr.bottom.toFixed(1) + " cellBottom=" + cr.bottom.toFixed(1));
            }
          }
        });
      }

      // 4. Active .sync-split.is-batching Stop button border, radius, height parity, and 6px gap
      document.querySelectorAll(".sync-split.is-batching").forEach((sp) => {
        if (!isVisible(sp)) return;
        const btns = Array.from(sp.querySelectorAll(":scope > button")).filter(isVisible);
        if (btns.length >= 2) {
          const [mainB, stopB] = btns;
          const mr = mainB.getBoundingClientRect();
          const sr = stopB.getBoundingClientRect();
          const scs = getComputedStyle(stopB);
          if (Math.abs(mr.height - sr.height) > 0.5) problems.push("Batching Stop height mismatch: " + mr.height + " vs " + sr.height);
          const gap = sr.left - mr.right;
          if (gap < 4.5 || gap > 7.5) problems.push("Batching Stop gap invalid: " + gap.toFixed(1));
          if (scs.borderLeftWidth !== "1px" || scs.borderTopLeftRadius === "0px") {
            problems.push("Batching Stop left border/radius truncated: borderL=" + scs.borderLeftWidth + " radTL=" + scs.borderTopLeftRadius);
          }
        }
      });

      // 5. Tablet/mobile <=860px <aside> height & open modal/drawer bounds + right-pinned close button
      if (vw <= 860) {
        const asideEl = document.querySelector("aside");
        if (asideEl && isVisible(asideEl) && asideEl.getBoundingClientRect().height > 125) {
          problems.push("Narrow <aside> stretched vertically: h=" + asideEl.getBoundingClientRect().height.toFixed(1));
        }
      }
      document.querySelectorAll(".modal-mask.open .modal-card").forEach((mc) => {
        const r = mc.getBoundingClientRect();
        if (r.left < 4 || r.right > vw - 4 || r.top < 4 || r.bottom > vh - 4) {
          problems.push("Modal card clipped: " + JSON.stringify({ l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), vw, vh }));
        }
        const closeBtn = mc.querySelector(":scope > .panel-hdr > button");
        if (closeBtn && isVisible(closeBtn) && closeBtn.getBoundingClientRect().left < r.left + r.width * 0.65) {
          problems.push("Modal close ✕ button wrapped to left: left=" + closeBtn.getBoundingClientRect().left.toFixed(1));
        }
      });
      document.querySelectorAll(".drawer-mask.open .drawer-panel").forEach((dp) => {
        const r = dp.getBoundingClientRect();
        if (r.left < -1 || r.right > vw + 1) {
          problems.push("Drawer panel overflow: left=" + r.left.toFixed(1) + " right=" + r.right.toFixed(1) + " vw=" + vw);
        }
      });

      // 6. English mode zero untranslated CJK text
      if (${JSON.stringify(checkEnglishNoCjk)}) {
        const cjkRe = /[\\u4e00-\\u9fff]/;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const p = node.parentElement;
          if (!p || !isVisible(p)) continue;
          if (p.closest("#langToggleBtn, #loginLangBtn, .upd-notes-box")) continue;
          const txt = (node.nodeValue || "").trim();
          if (txt && cjkRe.test(txt)) {
            problems.push("CJK leak in EN mode (<" + p.tagName.toLowerCase() + (p.id ? "#" + p.id : "") + ">): " + txt.slice(0, 50));
          }
        }
      }

      return problems;
    })()`);
    if (res.length) issues.push({ label, problems: res });
  };

  const waitForUi = async (expression, description) => {
    const deadline = Date.now() + 3000;
    while (!await evalJs(expression)) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for " + description);
      await sleep(40);
    }
  };
  const dialogOpen = 'Boolean(document.getElementById("modelMappingDialog")?.getClientRects().length)';
  const openModelEditor = async (external) => {
    const selector = '#modelsManageBody button[data-click="editModelMapping"][data-arg="' + external + '"]';
    await evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await waitForUi(dialogOpen, "Edit Model dialog for " + external);
    assert.equal(await evalJs('document.getElementById("mappingExternal").value'), external);
    assert.ok(await evalJs(`document.querySelector("#mappingForm select#mappingTarget") !== null`));
    assert.ok(await evalJs(`(() => {
      const card = document.getElementById("modelMappingDialog");
      const rect = card.getBoundingClientRect();
      return rect.left >= 0 && rect.top >= 0 && rect.bottom <= innerHeight + 1 && rect.right <= innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1;
    })()`), "Model editor must fit the viewport");
  };
  const checkModelTables = async (width) => {
    assert.equal(await evalJs("window.innerWidth"), width, "Model table viewport was not applied");
    await waitForUi(`document.querySelector("#modelsManageBody .tier-name") && document.querySelector("#upstreamCatalogBody .tier-name") !== null`, "model tables");
    const result = await evalJs(`(() => {
      const read = (name, tierCol, modelCol) => {
        const body = document.getElementById(name);
        const wrap = body.closest(".table-wrap") || body.closest("table").parentElement;
        const rows = [...body.rows].map(row => {
          const identity = row.cells[modelCol]?.querySelector(".model-identity");
          return {
            count: row.cells.length,
            checkbox: Boolean(row.cells[0]?.querySelector('input[type="checkbox"]')),
            status: row.cells[2]?.textContent.trim(),
            id: row.cells[1]?.textContent.trim(),
            tier: row.cells[tierCol]?.querySelector(".tier-name")?.textContent.trim(),
            detail: row.cells[tierCol]?.textContent.trim(),
            model: identity?.textContent.trim(),
            source: identity?.dataset.source,
            edit: row.cells[5]?.querySelector('button[data-click="editModelMapping"]')?.dataset.arg,
          };
        });
        return { rows, overflow: wrap.scrollWidth - wrap.clientWidth,
          inlineEditors: body.querySelectorAll("select, textarea, input:not([type=checkbox])").length };
      };
      return { managed: read("modelsManageBody", 3, 4), upstream: read("upstreamCatalogBody", 0, 1) };
    })()`);
    const { managed, upstream } = result;
    for (const [name, table] of Object.entries(result)) {
      assert.ok(table.overflow <= 1, `${width}px ${name} table overflows by ${table.overflow}px`);
      assert.equal(table.inlineEditors, 0, `${name} must not have permanent form controls`);
    }
    const expectedTier = (id) => id;
    const assertIdentity = (row, model, context) => {
      assert.equal(row.tier, expectedTier(model.id), context + " tier");
      if (model.id.endsWith("-think")) assert.match(row.detail, /think/i, context + " thinking ID");
      assert.equal(row.source, model.observedSource || "unknown", context + " source");
      if (!model.upstreamModel) assert.ok(row.model, context + " missing model must have a placeholder");
      else assert.ok(row.model?.includes(model.upstreamModel), context + " should show " + model.upstreamModel);
    };
    assert.equal(upstream.rows.length, mockUpstream.length);
    assert.deepEqual(upstream.rows.map(row => row.tier), mockUpstream.map(model => model.id), "Upstream tier IDs must remain exact");
    const unmatched = [...upstream.rows];
    for (const model of mockUpstream) {
      const idx = unmatched.findIndex((row) => row.tier === expectedTier(model.id)
        && /think/i.test(row.detail) === model.id.endsWith("-think"));
      assert.ok(idx >= 0, "No distinct upstream row for " + model.id);
      assertIdentity(unmatched.splice(idx, 1)[0], model, model.id);
    }
    assert.equal(managed.rows.length, initialMappings.length, "Upper table must contain only the public mapping rows");
    for (const model of mockAdminModels().filter((m) => initialMappings.some((initial) => initial.external === m.id))) {
      const row = managed.rows.find((item) => item.edit === model.id);
      assert.ok(row, "Missing Edit button for " + model.id);
      assert.equal(row.count, 6, "Six columns for " + model.id);
      assert.ok(row.checkbox, "Selection must be in column 1");
      assert.ok(row.id === model.id, "Public model ID text must remain exact");
      assert.ok(!row.id.startsWith("quick-"), "Upper table must not render internal quick-* IDs");
      assert.ok(row.status, "Model status must be in column 3");
      assertIdentity(row, mockUpstream.find((m) => m.id === model.routeTarget), model.id);
    }
  };

  // ==================== 1. 1440x900 Desktop Functional + Regressions (a)-(f) + Batching + Copy-for-AI Gate ====================
  await setViewport(1440, 900);
  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/dashboard` }, sessionId);
  await cdp("Page.bringToFront", {}, sessionId);
  await sleep(500);

  await auditCurrentView("1440-zh-light-overview");
  await evalJs("loadOverview()");
  await evalJs(`window.setOvDist('tier')`);
  assert.equal(await evalJs(`document.getElementById('ovDistTitle').textContent`), "网关发起档位分布（按 Token）");
  assert.ok(await evalJs(`document.getElementById('ovDonut').textContent.includes('quick-balanced-think')`));
  await evalJs(`window.setOvDist('routed')`);
  assert.equal(await evalJs(`document.getElementById('ovDistTitle').textContent`), "实际路由模型分布（按 Token）");
  await evalJs(`window.setOvDist('model')`);
  await auditCurrentView("1440-zh-light-overview-model-routing-distributions");
  await evalJs(`document.querySelector('[data-tab="credentials"]').click()`);
  for (let i = 0; i < 40; i += 1) {
    const ready = await evalJs(`(() => {
      const rows = document.querySelectorAll('#credTableBody tr').length;
      const btn = document.getElementById('credSyncQuotaBtn');
      return rows >= 7 && Boolean(btn) && !btn.disabled;
    })()`);
    if (ready) break;
    await sleep(100);
  }
  await sleep(140);
  await auditCurrentView("1440-zh-light-credentials");

  // --- Regression (a.1): 5-per-batch chunking + Stop halts Batch 2 + #uiConfirmModal geometry ---
  await evalJs(`["slot-01", "slot-02", "slot-03", "slot-04", "slot-05", "slot-06", "slot-07"].forEach((id) => window.toggleCredSelect(id, true))`);
  await sleep(80);
  quotaCalls.length = 0;
  holdBatchOpen = true;
  await evalJs(`document.getElementById("credSyncQuotaBtn").click()`);
  for (let i = 0; i < 20; i += 1) {
    const opened = await evalJs(`Boolean(document.getElementById("uiConfirmModal")?.classList.contains("open"))`);
    if (opened) break;
    await sleep(40);
  }
  await auditCurrentView("1440-zh-light-modal-confirm");
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  for (let i = 0; i < 20 && quotaCalls.length === 0; i += 1) await sleep(50);
  await sleep(60);
  assert.equal(quotaCalls.length, 1, "Batch 1 should dispatch exactly 1 /v1/quota request while held open");
  assert.equal(quotaCalls[0].slotIds.length, 5, "Batch 1 must enforce 5-per-batch chunk size");
  await auditCurrentView("1440-zh-light-credentials-batching");
  await evalJs(`document.querySelector('[data-tab="overview"]').click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-overview-batching");
  await evalJs(`document.querySelector('[data-tab="credentials"]').click()`);
  await sleep(80);
  // Click Stop while Batch 1 is in flight -> Batch 2 must NOT be dispatched!
  await evalJs(`document.getElementById("credCancelBatchBtn").click()`);
  await sleep(40);
  holdBatchOpen = false;
  releasePending();
  await waitForCondition(`!document.getElementById("credSyncSplit")?.classList.contains("is-batching")`);
  await sleep(60);
  assert.equal(quotaCalls.length, 1, "Clicking Stop must halt Batch 2 (expected 1 total quota batch, got " + quotaCalls.length + ")");
  const stillBatchingAfterStop = await evalJs(`Boolean(document.getElementById("credSyncSplit")?.classList.contains("is-batching"))`);
  assert.equal(stillBatchingAfterStop, false, "#credSyncSplit must exit .is-batching cleanly after Stop");

  // Run un-stopped 6-slot sync to verify multi-batch 5 + 1 progression
  await evalJs(`(() => {
    document.getElementById("credClearSelBtn")?.click();
    ["slot-01", "slot-02", "slot-03", "slot-04", "slot-05", "slot-06"].forEach((id) => window.toggleCredSelect(id, true));
  })()`);
  await sleep(60);
  quotaCalls.length = 0;
  await evalJs(`document.getElementById("credSyncQuotaBtn").click()`);
  await waitForCondition(`document.getElementById("uiConfirmModal")?.classList.contains("open")`);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  await waitForCondition(`!document.getElementById("credSyncSplit")?.classList.contains("is-batching")`);
  for (let i = 0; i < 30 && quotaCalls.length < 2; i += 1) await sleep(40);
  assert.equal(quotaCalls.length, 2, "6 selected slots must split into 2 batches (5 + 1)");
  assert.deepEqual(quotaCalls.map((c) => c.slotIds.length), [5, 1], "Batch chunk sizes must be [5, 1]");

  // --- Regression (a.2): Batch enable triggers zero double sync (single scoped /v1/quota call) ---
  await evalJs(`(() => {
    document.getElementById("credClearSelBtn")?.click();
    ["slot-01", "slot-02"].forEach((id) => window.toggleCredSelect(id, true));
  })()`);
  await sleep(60);
  quotaCalls.length = 0;
  batchCalls.length = 0;
  await evalJs(`document.getElementById("credBatchEnableBtn").click()`);
  await waitForCondition(`document.getElementById("uiConfirmModal")?.classList.contains("open")`);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  for (let i = 0; i < 30 && quotaCalls.length < 1; i += 1) await sleep(40);
  await waitForCondition(`!document.getElementById("credSyncSplit")?.classList.contains("is-batching")`);
  await sleep(60);
  const enableBatchCalls = batchCalls.filter((c) => c.action === "enable");
  assert.equal(enableBatchCalls.length, 1, "Batch enable must issue 1 /v1/admin/keys/batch enable call");
  assert.equal(quotaCalls.length, 1, "Batch enable must trigger exactly 1 scoped quota sync (zero double sync)");
  assert.deepEqual([...quotaCalls[0].slotIds].sort(), ["slot-01", "slot-02"], "Batch enable quota sync must be strictly scoped to enabled slots");

  // --- Regression (a.3): Abnormal recheck excludes manually disabled (slot-09) & account_suspended (slot-08), includes recoverable (slot-10) ---
  await evalJs(`document.getElementById("credClearSelBtn")?.click()`);
  await sleep(60);
  batchCalls.length = 0;
  await evalJs(`document.getElementById("credBatchRecheckBtn").click()`);
  await waitForCondition(`document.getElementById("uiConfirmModal")?.classList.contains("open")`);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  for (let i = 0; i < 30 && batchCalls.filter((c) => c.action === "recheck").length < 1; i += 1) await sleep(40);
  await waitForCondition(`!document.getElementById("credSyncSplit")?.classList.contains("is-batching")`);
  await sleep(60);
  const recheckCalls = batchCalls.filter((c) => c.action === "recheck");
  assert.equal(recheckCalls.length, 1, "Abnormal recheck must dispatch /v1/admin/keys/batch recheck");
  const recheckedIds = recheckCalls.flatMap((c) => c.slotIds);
  assert.ok(!recheckedIds.includes("slot-08"), "Abnormal recheck MUST exclude account_suspended slot-08");
  assert.ok(!recheckedIds.includes("slot-09"), "Abnormal recheck MUST exclude manually disabled slot-09");
  assert.ok(recheckedIds.includes("slot-10"), "Abnormal recheck MUST include auto-disabled recoverable slot-10");

  // --- Regression (d): Previously uncovered modals (#syncAgentModal, #groupsModal, #assignGroupModal, #batchProxyModal) + #addModal tabs ---
  await evalJs(`document.getElementById("credSyncAgentsBtn").click()`);
  await sleep(90);
  assert.equal(await evalJs(`document.getElementById("syncAgentModal").classList.contains("open")`), true, "#syncAgentModal must open");
  await auditCurrentView("1440-zh-light-modal-sync-agent");
  await evalJs(`document.getElementById("syncAgentCloseBtn").click()`);
  await sleep(60);

  await evalJs(`document.getElementById("credManageGroupsBtn").click()`);
  await sleep(110);
  assert.equal(await evalJs(`document.getElementById("groupsModal").classList.contains("open")`), true, "#groupsModal must open");
  await auditCurrentView("1440-zh-light-modal-groups");
  await evalJs(`window.closeGroupsModal()`);
  await sleep(60);

  await evalJs(`window.toggleCredSelect("slot-01", true)`);
  await sleep(50);
  await evalJs(`document.getElementById("credBatchGroupBtn").click()`);
  await sleep(90);
  assert.equal(await evalJs(`document.getElementById("assignGroupModal").classList.contains("open")`), true, "#assignGroupModal must open");
  await auditCurrentView("1440-zh-light-modal-assign-group");
  await evalJs(`window.closeAssignGroupModal(null)`);
  await sleep(60);

  await evalJs(`document.getElementById("credBatchProxyBtn").click()`);
  await sleep(90);
  assert.equal(await evalJs(`document.getElementById("batchProxyModal").classList.contains("open")`), true, "#batchProxyModal must open");
  await auditCurrentView("1440-zh-light-modal-batch-proxy");
  await evalJs(`window.closeBatchProxyModal()`);
  await sleep(60);
  await evalJs(`document.getElementById("credClearSelBtn")?.click()`);
  await sleep(50);

  // #addModal tabs (OAuth / Cookie / JSON) + Regression (f) Scoped JSON import (unscopedQuotaCalls === 0)
  await evalJs(`document.querySelector('[data-open-add-modal]').click()`);
  await sleep(90);
  await auditCurrentView("1440-zh-light-modal-add-oauth");
  await evalJs(`document.getElementById("addTabCurl").click()`);
  await sleep(80);
  assert.equal(await evalJs(`getComputedStyle(document.getElementById("addPaneCurl")).display !== "none"`), true, "#addPaneCurl must be visible");
  await auditCurrentView("1440-zh-light-modal-add-curl");
  await evalJs(`document.getElementById("addTabBatch").click()`);
  await sleep(80);
  assert.equal(await evalJs(`getComputedStyle(document.getElementById("addPaneBatch")).display !== "none"`), true, "#addPaneBatch must be visible");
  await auditCurrentView("1440-zh-light-modal-add-batch");

  // Perform JSON import and confirm zero unscoped /v1/quota calls
  const quotaCountBeforeImport = quotaCalls.length;
  importJsonCalls.length = 0;
  await evalJs(`(() => {
    const inp = document.getElementById("modalBatchJsonInput");
    inp.value = JSON.stringify([{ apiKey: "oauth:dummy-qa-import-token", label: "imported-qa@example.com" }]);
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("confirmAddKeyBtn").click();
  })()`);
  await sleep(220);
  assert.equal(importJsonCalls.length, 1, "JSON import must POST to /v1/admin/keys/import-json");
  assert.equal(await evalJs(`document.getElementById("addModal").classList.contains("open")`), false, "#addModal must close after JSON import");
  assert.equal(quotaCalls.length, quotaCountBeforeImport, "JSON import must not repeat the server-side quota sync");
  await evalJs(`localStorage.removeItem("aq_add_modal_mode")`);

  // --- Regression (c): One-Click Share / Playground dynamic model sync ---
  await evalJs(`document.querySelector('[data-tab="clientkeys"]').click()`);
  await sleep(140);
  const shareWithTaskLaneOn = await evalJs(`document.getElementById("snippetShare").textContent`);
  const pgModelsWithTaskLaneOn = await evalJs(`Array.from(document.getElementById("pgModel").options).map((o) => o.value)`);
  assert.ok(shareWithTaskLaneOn.includes("quick-opus55"), "One-Click Share must list quick-opus55 when taskLaneEnabled=true");
  assert.ok(await evalJs('document.querySelectorAll("#modelsManageBody tr").length') >= initialMappings.length, "Mapping table must retain all five initial rows");
  assert.ok(pgModelsWithTaskLaneOn.includes("quick-opus55"), "Playground #pgModel must include quick-opus55 when taskLaneEnabled=true");

  // Toggle taskLaneEnabled OFF on Routing tab -> Share & Playground must drop quick-opus55 dynamically
  await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
  await sleep(120);
  await evalJs(`(() => {
    const cb = document.getElementById("cfgTaskLaneEnabled");
    cb.checked = false;
    cb.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(220);
  await evalJs(`document.querySelector('[data-tab="clientkeys"]').click()`);
  await sleep(140);
  const shareWithTaskLaneOff = await evalJs(`document.getElementById("snippetShare").textContent`);
  const pgModelsWithTaskLaneOff = await evalJs(`Array.from(document.getElementById("pgModel").options).map((o) => o.value)`);
  assert.ok(!shareWithTaskLaneOff.includes("quick-opus55"), "One-Click Share must remove quick-opus55 when taskLaneEnabled=false");
  assert.ok(!pgModelsWithTaskLaneOff.includes("quick-opus55"), "Playground #pgModel must remove quick-opus55 when taskLaneEnabled=false");

  // Disable claude-sonnet-5-5-think on Models tab -> Share & Playground must drop it dynamically
  await evalJs(`document.querySelector('[data-tab="models"]').click()`);
  await sleep(100);
  await evalJs(`window.toggleSingleModel("claude-sonnet-5-5-think", false)`);
  await sleep(200);
  await evalJs(`document.querySelector('[data-tab="clientkeys"]').click()`);
  await sleep(120);
  const shareAfterDisableModel = await evalJs(`document.getElementById("snippetShare").textContent`);
  const pgModelsAfterDisableModel = await evalJs(`Array.from(document.getElementById("pgModel").options).map((o) => o.value)`);
  assert.ok(!shareAfterDisableModel.includes("claude-sonnet-5-5-think"), "One-Click Share must omit disabled models");
  assert.ok(shareAfterDisableModel.includes("claude-sonnet-5-5"), "One-Click Share must retain enabled models");
  assert.ok(!pgModelsAfterDisableModel.includes("claude-sonnet-5-5-think"), "Playground #pgModel must omit disabled models");
  await evalJs(`window.setCkConnectTab("test")`);
  await sleep(80);
  await auditCurrentView("1440-zh-light-clientkeys-playground");
  await evalJs(`window.setCkConnectTab("share")`);
  // Restore claude-sonnet-5-5-think & taskLaneEnabled=true
  await evalJs(`document.querySelector('[data-tab="models"]').click()`);
  await sleep(80);
  await evalJs(`window.toggleSingleModel("claude-sonnet-5-5-think", true)`);
  await sleep(160);
  await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
  await sleep(100);
  await evalJs(`(() => {
    const cb = document.getElementById("cfgTaskLaneEnabled");
    cb.checked = true;
    cb.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(200);

  // --- Regression (b): BaseHash diff expand/acknowledge & badge sync ---
  stateSettings.customAgentPrompt = "Custom QA coding assistant instructions.";
  stateSettings.customAgentPromptBaseHash = "00000000";
  await cdp("Page.reload", {}, sessionId);
  for (let i = 0; i < 40; i += 1) {
    const ready = await evalJs(`(() => {
      const tab = document.querySelector('[data-tab="routing"]');
      const badge = document.getElementById("promptSuiteStateBadge");
      return Boolean(tab && badge && badge.classList.contains("pill-warn"));
    })()`);
    if (ready) break;
    await sleep(80);
  }
  await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
  await sleep(140);
  assert.equal(
    await evalJs(`document.getElementById("promptSuiteStateBadge").classList.contains("pill-warn")`),
    true,
    "#promptSuiteStateBadge must display pill-warn when customAgentPromptBaseHash is outdated",
  );
  await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
  await waitForSelector('[data-pinsp-edit="agent"]');
  await sleep(40);
  assert.equal(
    await evalJs(`Boolean(document.querySelector('#promptInspectorList .pill-warn'))`),
    true,
    "Prompt Suite card must display pill-warn when hasDefaultUpdate=true",
  );
  await evalJs(`document.querySelector('[data-pinsp-edit="agent"]').click()`);
  await sleep(100);
  assert.equal(
    await evalJs(`getComputedStyle(document.getElementById("promptUpdateBanner")).display !== "none"`),
    true,
    "#promptUpdateBanner must be visible when BaseHash is outdated",
  );
  assert.equal(
    await evalJs(`getComputedStyle(document.getElementById("promptDefaultDiffBox")).display`),
    "none",
    "#promptDefaultDiffBox must start collapsed",
  );
  await evalJs(`document.getElementById("promptToggleDefaultDiffBtn").click()`);
  await sleep(80);
  assert.equal(
    await evalJs(`getComputedStyle(document.getElementById("promptDefaultDiffBox")).display !== "none"`),
    true,
    "#promptDefaultDiffBox must expand on toggle click",
  );
  assert.ok(
    (await evalJs(`document.getElementById("promptDefaultDiffPre").textContent.length`)) > 50,
    "#promptDefaultDiffPre must display built-in default prompt text",
  );
  await auditCurrentView("1440-zh-light-prompt-editor-basehash-diff");
  await evalJs(`document.getElementById("promptAckUpdateBtn").click()`);
  await waitForCondition(`getComputedStyle(document.getElementById("promptUpdateBanner")).display === "none" && !document.querySelector('#promptInspectorList .pill-warn')`);
  assert.equal(
    await evalJs(`getComputedStyle(document.getElementById("promptUpdateBanner")).display`),
    "none",
    "#promptUpdateBanner must hide after acknowledging default update",
  );
  assert.equal(
    await evalJs(`document.getElementById("promptSuiteStateBadge").classList.contains("pill-warn")`),
    false,
    "#promptSuiteStateBadge must clear pill-warn after acknowledge",
  );
  assert.equal(
    await evalJs(`document.getElementById("promptSuiteStateBadge").classList.contains("pill-ok")`),
    true,
    "#promptSuiteStateBadge must stay pill-ok (custom) after acknowledge",
  );
  assert.equal(
    await evalJs(`Boolean(document.querySelector('#promptInspectorList .pill-warn'))`),
    false,
    "Prompt Suite card must clear pill-warn after acknowledge",
  );
  // Restore clean built-in default so subsequent sweeps see clean default state
  await evalJs(`(() => {
    document.getElementById("promptEditorResetBtn").click();
    document.getElementById("promptEditorSaveBtn").click();
  })()`);
  await waitForCondition(`!document.getElementById("promptEditorModal").classList.contains("open") && !document.getElementById("promptSuiteStateBadge").classList.contains("pill-ok")`);
  assert.equal(stateSettings.customAgentPrompt, "", "Resetting agent prompt must clear customAgentPrompt");
  assert.equal(stateSettings.customAgentPromptBaseHash, "", "Resetting agent prompt must clear customAgentPromptBaseHash");
  await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
  await sleep(80);

  // Routing simplified layout + Unified 11-group Prompt Suite + "Copy All for AI" export check
  await evalJs(`document.getElementById("advRoutingToggleBtn").click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-routing");

  await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
  await waitForSelector('[data-pinsp-edit="extra"]');
  await sleep(40);
  await auditCurrentView("1440-zh-light-prompt-suite");

  // Click "一键复制全部（发给 AI）" in ZH mode and validate real clipboard + exported Markdown structure!
  await evalJs(`document.getElementById("copyAllPromptsForAiBtn").click()`);
  await sleep(80);
  const copiedZhMd = await evalJs(`navigator.clipboard.readText()`);
  assert.ok(copiedZhMd.includes("# aws-quick2api 系统注入提示词集（共 11 组）"), "ZH clipboard export must contain 11-group title");
  assert.ok(copiedZhMd.includes("## 给 AI 的架构背景与修改红线"), "ZH AI export must include guardrail briefing");
  assert.ok(copiedZhMd.includes("TOOL_BRIDGE_MODE=auto"), "ZH AI export must include TOOL_BRIDGE_MODE in coupled switches");
  assert.ok(copiedZhMd.includes("## 一、可自定义热改组"), "ZH AI export must separate editable section");
  assert.ok(copiedZhMd.includes("## 二、协议内置只读参考组"), "ZH AI export must separate read-only protocol section");
  assert.ok(copiedZhMd.includes("## 三、我的调优诉求"), "ZH AI export must end with ready-to-fill tuning prompt");
  if (DUMP_AI_MD_FILE) fs.writeFileSync(DUMP_AI_MD_FILE, copiedZhMd, "utf8");

  // --- Regression (e): Dynamic maxTicks+1 AI export fence & LAN non-HTTPS clipboard fallback ---
  await evalJs(`document.querySelector('[data-pinsp-edit="extra"]').click()`);
  await sleep(100);
  await auditCurrentView("1440-zh-light-prompt-editor-stacked");
  await evalJs(`(() => {
    document.getElementById("promptEditorTextarea").value = "Use this snippet:\\n\`\`\`ts\\nconst x = 1;\\n\`\`\`\\nPrefer concise TypeScript snippets.";
    document.getElementById("promptEditorSaveBtn").click();
  })()`);
  await waitForCondition(`!document.getElementById("promptEditorModal").classList.contains("open") && promptInspectorItemsCache.some((it) => it.id === "tool_bridge_extra" && it.customized)`);
  await evalJs(`document.getElementById("copyAllPromptsForAiBtn").click()`);
  await sleep(80);
  // The Windows clipboard can convert LF to CRLF.
  const fencedMd = (await evalJs(`navigator.clipboard.readText()`)).replace(/\r\n/g, "\n");
  const extraCardIdx = fencedMd.indexOf("[TOOL_BRIDGE_EXTRA_NOTE");
  assert.ok(extraCardIdx !== -1, "Exported Markdown must include [TOOL_BRIDGE_EXTRA_NOTE card header");
  const extraCardSection = fencedMd.slice(extraCardIdx, extraCardIdx + 420);
  assert.ok(
    extraCardSection.includes("````text\n") &&
      extraCardSection.includes("```ts\nconst x = 1;\n```") &&
      extraCardSection.includes("\n````"),
    "Card containing triple backticks MUST be wrapped in >=4 backtick fence (maxTicks+1)",
  );

  // Stub navigator.clipboard.writeText to reject (simulating LAN non-HTTPS) and verify fallback without exceptions
  await evalJs(`(() => {
    window.__origClipboardWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = () => Promise.reject(new DOMException("Blocked on non-HTTPS LAN", "NotAllowedError"));
    document.getElementById("copyAllPromptsForAiBtn").click();
  })()`);
  await sleep(90);
  assert.ok(
    await evalJs(`typeof window.__lastCopiedPromptsMd === "string" && window.__lastCopiedPromptsMd.includes("\`\`\`\`text")`),
    "Clipboard fallback on Copy All for AI must complete cleanly without throwing",
  );

  // Also verify strict non-HTTPS fallback modal (#uiPromptModal) when both clipboard API & execCommand fail on OAuth Discovery Copy
  await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
  await sleep(60);
  await evalJs(`document.querySelector('[data-open-add-modal]').click()`);
  await sleep(100);
  await evalJs(`(() => {
    window.__origExecCommand = document.execCommand ? document.execCommand.bind(document) : null;
    document.execCommand = () => false;
    document.getElementById("oauthDiscoveryCopyBtn").click();
  })()`);
  await sleep(120);
  assert.equal(
    await evalJs(`document.getElementById("uiPromptModal").classList.contains("open")`),
    true,
    "Non-HTTPS clipboard failure on OAuth copy must open #uiPromptModal manual-copy fallback",
  );
  assert.ok(
    await evalJs(`document.getElementById("uiPromptInput").value.includes("example.invalid/oauth/discovery")`),
    "#uiPromptModal fallback must populate the discovery URL for manual copy",
  );
  await auditCurrentView("1440-zh-light-modal-prompt-fallback");
  await evalJs(`(() => {
    document.getElementById("uiPromptCancelBtn").click();
    window.closeAddModal();
    if (window.__origClipboardWriteText) navigator.clipboard.writeText = window.__origClipboardWriteText;
    if (window.__origExecCommand) document.execCommand = window.__origExecCommand;
    delete window.__origClipboardWriteText;
    delete window.__origExecCommand;
  })()`);
  await sleep(80);

  // Reopen Prompt Suite, set clean extra note, and verify active agent sync Stop button + 5-per-batch sync
  await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
  await waitForSelector('[data-pinsp-edit="extra"]');
  await sleep(40);
  await evalJs(`document.querySelector('[data-pinsp-edit="extra"]').click()`);
  await sleep(80);
  await evalJs(`(() => {
    document.getElementById("promptEditorTextarea").value = "Prefer concise TypeScript snippets.";
    document.getElementById("promptEditorSaveBtn").click();
  })()`);
  await waitForCondition(`!document.getElementById("promptEditorModal").classList.contains("open")`);
  await sleep(40);

  syncAgentCalls.length = 0;
  holdBatchOpen = true;
  await evalJs(`document.getElementById("syncAgentPromptAllBtn").click()`);
  await sleep(60);
  await evalJs(`document.getElementById("uiConfirmOkBtn").click()`);
  await sleep(100);
  const suiteBatchingActive = await evalJs(
    `Boolean(document.getElementById("routingAgentSyncSplit")?.classList.contains("is-batching"))`
  );
  if (!suiteBatchingActive) {
    issues.push({ label: "1440-zh-light-prompt-suite-syncing", problems: ["#syncAgentPromptAllBtn failed to enter .is-batching state"] });
  }
  assert.equal(syncAgentCalls.length, 1, "Agent sync Batch 1 must dispatch while held open");
  assert.equal(syncAgentCalls[0].slotIds.length, 5, "Agent sync Batch 1 must enforce 5-per-batch chunk size");
  await auditCurrentView("1440-zh-light-prompt-suite-syncing");
  await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
  await sleep(80);
  await auditCurrentView("1440-zh-light-routing-row-syncing");
  // Click Stop on routing row agent sync -> Batch 2 must NOT be dispatched!
  await evalJs(`document.getElementById("routingRowCancelBatchBtn").click()`);
  await sleep(40);
  holdBatchOpen = false;
  releasePending();
  await sleep(220);
  assert.equal(syncAgentCalls.length, 1, "Stop on agent sync must halt Batch 2");

  // Model mappings are a complete editable table. Every initial row can be toggled, edited and deleted.
  await setViewport(2360, 1280);
  await evalJs('document.getElementById("toastStack")?.replaceChildren()');
  await evalJs("document.querySelector('[data-tab=\\\"models\\\"]').click()");
  await sleep(140);
  await checkModelTables(2360);
  await auditCurrentView("2360-zh-light-models");
  await maybeShoot("2360-zh-light-models.png");
  assert.equal(mappings.view().mappings.length, initialMappings.length, "Initial mapping table must contain all defaults");
  assert.deepEqual(mappings.snapshot, initialMappings, "Initial snapshot must expose complete mappings");

  const modelIds = initialMappings.map((m) => m.external);
  const firstModelId = modelIds[0];
  const secondModelId = modelIds[1];
  const confirmUi = async (accept) => {
    await waitForUi('document.getElementById("uiConfirmModal")?.classList.contains("open")', "model confirmation dialog");
    await evalJs('document.getElementById(' + JSON.stringify(accept ? "uiConfirmOkBtn" : "uiConfirmCancelBtn") + ').click()');
    await sleep(180);
  };

  await evalJs('document.getElementById("addMappingBtn").click()');
  await waitForUi(dialogOpen, "Add Model dialog");
  assert.equal(await evalJs('document.getElementById("mappingExternal").value'), "");
  await evalJs('document.getElementById("mappingExternal").value = "claude-custom-qa"; document.getElementById("mappingCancel").click()');
  await waitForUi("!" + dialogOpen, "cancelled Add Model dialog to close");
  assert.equal(mappingPosts, 0, "Cancelling a new mapping must not POST");
  assert.deepEqual(mappings.snapshot, initialMappings);

  const clipboardBeforeModelIdClick = await evalJs('navigator.clipboard.readText()');
  const copiedBefore = await evalJs('(() => { const el = document.querySelector("#modelsManageBody .public-model-id"); const text = el?.textContent || ""; el?.click(); return text; })()');
  await sleep(70);
  assert.equal(await evalJs('navigator.clipboard.readText()'), clipboardBeforeModelIdClick);
  assert.equal(await evalJs('document.querySelector("#modelsManageBody .public-model-id")?.textContent'), copiedBefore);
  assert.ok(!copiedBefore.startsWith("quick-"), "Public mapping IDs must stay client-facing names");

  await evalJs(`document.querySelector("#modelsManageBody [data-click=toggleModelRow][data-id=" + ${JSON.stringify(firstModelId)} + "]").click()`);
  await sleep(220);
  assert.equal(mappingPosts, 1);
  assert.equal(mappingActions.at(-1), "replace");
  assert.equal(mappings.view().mappings.find(m => m.external === firstModelId).enabled, false);
  assert.equal(mappings.view().mappings.length, initialMappings.length);

  await evalJs(`window.toggleModelSelect(${JSON.stringify(firstModelId)}, true); window.toggleModelSelect(${JSON.stringify(secondModelId)}, true)`);
  await evalJs('document.getElementById("batchDisableBtn").click()');
  await confirmUi(true);
  assert.equal(mappings.view().mappings.filter(m => [firstModelId, secondModelId].includes(m.external) && m.enabled === false).length, 2);
  await evalJs('document.getElementById("batchEnableBtn").click()');
  await confirmUi(true);
  assert.equal(mappings.view().mappings.filter(m => [firstModelId, secondModelId].includes(m.external) && m.enabled !== false).length, 2);

  await evalJs('document.getElementById("batchDeleteBtn").click()');
  await confirmUi(true);
  assert.equal(mappings.view().mappings.some(m => m.external === firstModelId), false, "Batch delete must remove selected mapping");
  assert.equal(mappings.view().mappings.length, initialMappings.length - 2);
  await evalJs('document.getElementById("modelClearSelBtn").click()');

  await evalJs('document.getElementById("resetModelsBtn").click()');
  await confirmUi(false);
  assert.equal(mappings.view().mappings.length, initialMappings.length - 2);
  await evalJs('document.getElementById("resetModelsBtn").click()');
  await confirmUi(true);
  assert.equal(mappingActions.at(-1), "reset");
  assert.deepEqual(mappings.snapshot, initialMappings);

  await evalJs('document.querySelector("#modelsManageBody button[data-click=editModelMapping]").click()');
  await waitForUi(dialogOpen, "Edit Model dialog");
  await evalJs('document.getElementById("mappingTarget").value = "quick-opus55"; document.getElementById("mappingTarget").dispatchEvent(new Event("change", { bubbles: true })); document.getElementById("mappingSave").click()');
  await waitForUi("!" + dialogOpen, "edited mapping dialog to close");
  assert.equal(mappings.snapshot.find(m => m.external === firstModelId).target, "quick-opus55");
  assert.equal(mappings.snapshot.length, initialMappings.length);
  await evalJs('document.getElementById("resetModelsBtn").click()');
  await confirmUi(true);
  assert.deepEqual(mappings.snapshot, initialMappings);
  await checkModelTables(2360);
  await maybeShoot("2360-zh-light-models-edit.png");

  // ==================== 2. Multi-Viewport (1440 / 1024 / 768) x Bilingual (ZH / EN) x Theme (Light / Dark) ====================
  const tabs = ["overview", "credentials", "clientkeys", "models", "routing", "logs"];
  const viewports = [
    { w: 1440, h: 900, tag: "1440" },
    { w: 1024, h: 820, tag: "1024" },
    { w: 768, h: 920, tag: "768" },
  ];

  for (const vp of viewports) {
    await setViewport(vp.w, vp.h);
    await sleep(90);

    for (const lang of ["zh", "en"]) {
      const curLang = await evalJs(`document.documentElement.lang.startsWith("en") ? "en" : "zh"`);
      if (curLang !== lang) {
        await evalJs(`(() => {
          const ts = document.getElementById("toastStack");
          if (ts) ts.innerHTML = "";
          document.getElementById("langToggleBtn").click();
        })()`);
        await sleep(140);
      }
      const checkEn = lang === "en";

      for (const theme of ["light", "dark"]) {
        const curTheme = await evalJs(`document.documentElement.getAttribute("data-theme") || "light"`);
        if (curTheme !== theme) {
          await evalJs(`document.getElementById("themeToggleBtn").click()`);
          await sleep(80);
        }

        // Sweep all 6 pages on Light (and key dense pages Overview/Credentials/Routing on Dark to keep runtime <15s)
        const tabList = theme === "light" ? tabs : ["overview", "credentials", "routing"];
        for (const tab of tabList) {
          await evalJs(`document.querySelector('[data-tab="${tab}"]').click()`);
          await sleep(100);
          if (tab === "models") await checkModelTables(vp.w);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-${tab}`, { checkEnglishNoCjk: checkEn });
          await maybeShoot(`${vp.tag}-${lang}-${theme}-${tab}.png`);
          if (tab === "models" && vp.tag === "1440" && lang === "zh" && theme === "light") {
            await openModelEditor("claude-opus-5-5");
            await auditCurrentView("1440-zh-light-models-edit");
            await maybeShoot("1440-zh-light-models-edit.png");
            await evalJs('document.getElementById("mappingCancel").click()');
            await waitForUi("!" + dialogOpen, "cancelled Edit Model dialog to close");
          }
          if (tab === "clientkeys" && checkEn && theme === "light" && vp.tag === "1440") {
            // Regression (c): Verify One-Click Share & Playground (#pgOutput + #pgPrompt) have zero CJK in EN mode
            const shareTextEn = await evalJs(`document.getElementById("snippetShare").textContent`);
            assert.ok(!/[\u4e00-\u9fff]/.test(shareTextEn), "EN One-Click Share #snippetShare leaked CJK: " + shareTextEn);
            await evalJs(`window.setCkConnectTab("test")`);
            await sleep(70);
            const pgOutEn = await evalJs(`document.getElementById("pgOutput").textContent`);
            const pgPromptEn = await evalJs(`document.getElementById("pgPrompt").value`);
            assert.ok(!/[\u4e00-\u9fff]/.test(pgOutEn), "EN Playground #pgOutput leaked CJK: " + pgOutEn);
            assert.ok(!/[\u4e00-\u9fff]/.test(pgPromptEn), "EN Playground #pgPrompt leaked CJK: " + pgPromptEn);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-clientkeys-playground`, { checkEnglishNoCjk: true });
            await evalJs(`window.setCkConnectTab("share")`);
            await sleep(50);
          }
        }

        // Audit modals & slide-over drawer at 1024px & 768px (and 1440px EN)
        if (theme === "light" || vp.tag === "768") {
          // Prompt Suite Modal (+ EN Copy All for AI verification)
          await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
          await sleep(70);
          await evalJs(`document.getElementById("openPromptInspectorBtn").click()`);
          await waitForSelector('[data-pinsp-edit="extra"]');
          await sleep(30);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-prompt-suite`, { checkEnglishNoCjk: checkEn });
          if (lang === "en" && vp.tag === "1440") {
            await evalJs(`document.getElementById("copyAllPromptsForAiBtn").click()`);
            await sleep(50);
            const copiedEnMd = await evalJs(`navigator.clipboard.readText()`);
            assert.ok(
              copiedEnMd.includes("## AI Tuning Context & Guardrails") &&
                copiedEnMd.includes("TOOL_BRIDGE_MODE=auto") &&
                copiedEnMd.includes("## Part III. My Tuning Goal"),
            );
          }
          await evalJs(`document.getElementById("promptInspectorCloseBtn").click()`);
          await sleep(60);

          // Add Credential Modal (+ tab checks on 1440 EN & 768)
          await evalJs(`document.querySelector('[data-open-add-modal]').click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-add-cred`, { checkEnglishNoCjk: checkEn });
          if ((lang === "en" && vp.tag === "1440") || (vp.tag === "768" && theme === "light")) {
            await evalJs(`document.getElementById("addTabCurl").click()`);
            await sleep(60);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-add-curl`, { checkEnglishNoCjk: checkEn });
            await evalJs(`document.getElementById("addTabBatch").click()`);
            await sleep(60);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-add-batch`, { checkEnglishNoCjk: checkEn });
            await evalJs(`document.getElementById("addTabOAuth").click()`);
            await sleep(50);
          }
          await evalJs(`window.closeAddModal()`);
          await sleep(60);

          // Uncovered Credentials modals on EN 1440 & 768 light (zero CJK + narrow viewport fit)
          if ((lang === "en" && vp.tag === "1440" && theme === "light") || (vp.tag === "768" && theme === "light")) {
            await evalJs(`document.querySelector('[data-tab="credentials"]').click()`);
            await sleep(80);
            await evalJs(`document.getElementById("credSyncAgentsBtn").click()`);
            await sleep(80);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-sync-agent`, { checkEnglishNoCjk: checkEn });
            await evalJs(`document.getElementById("syncAgentCloseBtn").click()`);
            await sleep(50);

            await evalJs(`document.getElementById("credManageGroupsBtn").click()`);
            await sleep(90);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-groups`, { checkEnglishNoCjk: checkEn });
            await evalJs(`window.closeGroupsModal()`);
            await sleep(50);

            await evalJs(`window.toggleCredSelect("slot-01", true)`);
            await sleep(40);
            await evalJs(`document.getElementById("credBatchGroupBtn").click()`);
            await sleep(80);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-assign-group`, { checkEnglishNoCjk: checkEn });
            await evalJs(`window.closeAssignGroupModal(null)`);
            await sleep(50);

            await evalJs(`document.getElementById("credBatchProxyBtn").click()`);
            await sleep(80);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-batch-proxy`, { checkEnglishNoCjk: checkEn });
            await evalJs(`window.closeBatchProxyModal()`);
            await sleep(50);

            await evalJs(`document.getElementById("credSyncQuotaBtn").click()`);
            await sleep(70);
            await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-confirm`, { checkEnglishNoCjk: checkEn });
            await evalJs(`document.getElementById("uiConfirmCancelBtn").click()`);
            await sleep(50);
            await evalJs(`document.getElementById("credClearSelBtn")?.click()`);
            await sleep(40);
          }

          // Create Sub-Key Modal
          await evalJs(`document.querySelector('[data-tab="clientkeys"]').click()`);
          await sleep(70);
          await evalJs(`document.getElementById("openCreateCkModalBtn").click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-subkey`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeCkModal()`);
          await sleep(60);

          // Update Modal
          await evalJs(`document.getElementById("versionPillBtn")?.click()`);
          await sleep(90);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-modal-update`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeUpdateModal()`);
          await sleep(60);

          // Trace Drawer
          await evalJs(`document.querySelector('[data-tab="logs"]').click()`);
          await sleep(80);
          await evalJs(`window.openTrace("req-101")`);
          await sleep(110);
          await auditCurrentView(`${vp.tag}-${lang}-${theme}-drawer-trace`, { checkEnglishNoCjk: checkEn });
          await evalJs(`window.closeTraceDrawer()`);
          await sleep(60);

          // Regression #7 & #8 (1440 light, both zh-CN & en):
          //   7) Cross-page checkbox/toggle pixel-locked alignment (0px drift + zero col1 ellipsis dots)
          //   8) Virtual-scroll table-layout: fixed column lock (0px column shift across scroll positions)
          if (vp.tag === "1440" && theme === "light") {
            const alignPoints = [];
            for (const [tabName, tbodyId] of [
              ["credentials", "credTableBody"],
              ["clientkeys", "clientKeysBody"],
            ]) {
              await evalJs(`document.querySelector('[data-tab="${tabName}"]').click()`);
              await sleep(90);
              const pt = await evalJs(`(() => {
                const tbody = document.getElementById("${tbodyId}");
                const tbl = tbody && tbody.closest("table");
                if (!tbl) return null;
                const thCb = tbl.querySelector("thead th:nth-child(1) input[type=checkbox]");
                const tdCb = tbody.querySelector("tr td:nth-child(1) input[type=checkbox]");
                const tdSw = tbody.querySelector("tr td:nth-child(2) .switch");
                const th3 = tbl.querySelector("thead th:nth-child(3)");
                const td1 = tbody.querySelector("tr td:nth-child(1)");
                if (!thCb || !tdCb || !tdSw || !th3 || !td1) return null;
                const thCbR = thCb.getBoundingClientRect();
                const cbR = tdCb.getBoundingClientRect();
                const swR = tdSw.getBoundingClientRect();
                const th3R = th3.getBoundingClientRect();
                return {
                  tab: "${tabName}",
                  tableLayout: getComputedStyle(tbl).tableLayout,
                  thCbLeft: Math.round(thCbR.left * 10) / 10,
                  tdCbLeft: Math.round(cbR.left * 10) / 10,
                  tdSwLeft: Math.round(swR.left * 10) / 10,
                  th3Left: Math.round(th3R.left * 10) / 10,
                  cbCenterYDelta: Math.round(Math.abs((cbR.top + cbR.height / 2) - (swR.top + swR.height / 2)) * 10) / 10,
                  td1Overflow: td1.scrollWidth - td1.clientWidth,
                };
              })()`);
              assert.ok(pt, `Expected checkbox/toggle geometry on ${tabName} (${lang})`);
              assert.equal(pt.tableLayout, "fixed", `Expected table-layout: fixed on ${tabName} (${lang})`);
              assert.ok(Math.abs(pt.thCbLeft - pt.tdCbLeft) <= 1, `Header/row checkbox drift on ${tabName} (${lang}): ${JSON.stringify(pt)}`);
              assert.ok(pt.cbCenterYDelta <= 1, `Checkbox/switch vertical centerline drift on ${tabName} (${lang}): ${JSON.stringify(pt)}`);
              assert.ok(pt.td1Overflow <= 0, `Checkbox column overflow (ellipsis dots) on ${tabName} (${lang}): ${JSON.stringify(pt)}`);
              alignPoints.push(pt);
            }
            const spread = (key) => Math.max(...alignPoints.map((p) => p[key])) - Math.min(...alignPoints.map((p) => p[key]));
            assert.ok(spread("tdCbLeft") <= 1, `Cross-page checkbox X drift (${lang}): ${JSON.stringify(alignPoints)}`);
            assert.ok(spread("tdSwLeft") <= 1, `Cross-page toggle switch X drift (${lang}): ${JSON.stringify(alignPoints)}`);
            assert.ok(spread("th3Left") <= 1, `Cross-page primary col X drift (${lang}): ${JSON.stringify(alignPoints)}`);

            // Virtual-scroll column lock (0px shift across 0% -> 50% -> 100% scroll on logs, creds, clientkeys)
            for (const [tabName, wrapId] of [
              ["logs", "logsTableWrap"],
              ["credentials", "credTableWrap"],
              ["clientkeys", "clientKeysTableWrap"],
            ]) {
              await evalJs(`document.querySelector('[data-tab="${tabName}"]').click()`);
              await sleep(80);
              const snapCols = () => evalJs(`(() => {
                const w = document.getElementById("${wrapId}");
                const tbl = w && w.querySelector("table");
                return {
                  tableLayout: tbl ? getComputedStyle(tbl).tableLayout : "",
                  ths: [...(w ? w.querySelectorAll("thead th") : [])].map((th) => {
                    const r = th.getBoundingClientRect();
                    return { left: Math.round(r.left * 10) / 10, width: Math.round(r.width * 10) / 10 };
                  }),
                };
              })()`);
              const c0 = await snapCols();
              assert.equal(c0.tableLayout, "fixed", `Expected table-layout: fixed on ${wrapId} (${lang})`);
              await evalJs(`(() => { const w = document.getElementById("${wrapId}"); if (w) { w.scrollTop = Math.round(w.scrollHeight * 0.5); w.dispatchEvent(new Event("scroll")); } })()`);
              await sleep(60);
              const c1 = await snapCols();
              await evalJs(`(() => { const w = document.getElementById("${wrapId}"); if (w) { w.scrollTop = w.scrollHeight; w.dispatchEvent(new Event("scroll")); } })()`);
              await sleep(60);
              const c2 = await snapCols();
              await evalJs(`(() => { const w = document.getElementById("${wrapId}"); if (w) { w.scrollTop = 0; w.dispatchEvent(new Event("scroll")); } })()`);
              let maxShiftPx = 0;
              for (let ci = 0; ci < c0.ths.length; ci++) {
                maxShiftPx = Math.max(
                  maxShiftPx,
                  Math.abs(c0.ths[ci].left - c1.ths[ci].left),
                  Math.abs(c0.ths[ci].left - c2.ths[ci].left),
                  Math.abs(c0.ths[ci].width - c1.ths[ci].width),
                  Math.abs(c0.ths[ci].width - c2.ths[ci].width),
                );
              }
              assert.equal(maxShiftPx, 0, `Column shift detected while scrolling ${wrapId} (${lang}): ${maxShiftPx}px`);
            }
          }
        }
      }
    }
  }

  // A custom mapping can be added and removed with the single-row delete action.
  await evalJs('document.querySelector("[data-tab=\\"models\\"]").click()');
  await sleep(120);
  await evalJs('document.getElementById("addMappingBtn").click()');
  await waitForUi(dialogOpen, "custom mapping editor");
  await evalJs('document.getElementById("mappingExternal").value = "claude-custom-single"; document.getElementById("mappingTarget").value = "quick-smart"; document.getElementById("mappingSave").click()');
  await waitForUi("!" + dialogOpen, "custom mapping save");
  assert.equal(mappings.snapshot.length, initialMappings.length + 1);
  // Row deletes live in the editor dialog now (the table keeps only the quick edit affordance).
  await evalJs('document.querySelector("#modelsManageBody button[data-click=editModelMapping][data-arg=claude-custom-single]").click()');
  await waitForUi(dialogOpen, "custom mapping editor reopen");
  await evalJs('document.getElementById("mappingRemove").click()');
  await confirmUi(true);
  await waitForUi("!" + dialogOpen, "custom mapping delete");
  assert.equal(mappings.snapshot.length, initialMappings.length);
  assert.equal(mappings.snapshot.some(m => m.external === "claude-custom-single"), false);

  // A target edit keeps the row's switch while reset clears every custom row again.
  mappings.replace([...initialMappings, { external: "qa-pinned-row", target: "quick-balanced", enabled: false }]);
  await evalJs("Promise.all([loadModelMappings(), loadModelsCatalog()])");
  await evalJs('document.querySelector("#modelsManageBody button[data-click=editModelMapping][data-arg=qa-pinned-row]").click()');
  await waitForUi(dialogOpen, "pinned row editor");
  await evalJs('document.getElementById("mappingTarget").value = "quick-smart"; document.getElementById("mappingSave").click()');
  await waitForUi("!" + dialogOpen, "pinned row preservation");
  const editedMapping = mappings.snapshot.find(m => m.external === "qa-pinned-row");
  assert.deepEqual(editedMapping, { external: "qa-pinned-row", target: "quick-smart", enabled: false });
  await evalJs('document.getElementById("resetModelsBtn").click()');
  await confirmUi(true);
  assert.deepEqual(mappings.snapshot, initialMappings);

  // Exercise real page controls on all list renderers, independently of the small API fixtures.
  await setViewport(1440, 900);
  await evalJs(`document.getElementById("langToggleBtn").click(); document.getElementById("themeToggleBtn").click()`);
  await sleep(120);
  const pagination = await evalJs(`(() => {
    const sample = (make) => Array.from({ length: 31 }, (_, i) => make(String(i + 1).padStart(2, "0")));
    const read = (id) => document.querySelector("#" + id + "Pager strong")?.textContent;
    const step = (id, dir) => document.querySelector("#" + id + "Pager [data-step=" + dir + "]").click();
    const paged = {};
    const verify = (id) => {
      const first = document.getElementById(id).innerHTML;
      step(id, "next");
      paged[id] = first !== document.getElementById(id).innerHTML && read(id).startsWith("2 / ");
    };
    const smallHidden = !document.querySelector("#modelsManageBodyPager:not([hidden])");
    poolSlotsCache = sample(n => ({ ...poolSlotsCache[0], slotId: "slot-" + n, label: "QA " + n, enabled: true }));
    logsCache = sample(n => ({ ...logsCache[0], id: "trace-" + n, requestedModel: "model-" + n }));
    clientKeysCache = sample(n => ({ ...clientKeysCache[0], id: "ck-" + n, name: "Client " + n }));
    accountGroupsCache = sample(n => ({ name: "Group " + n, totalAccounts: 1, enabledAccounts: 1, healthyAccounts: 1 }));
    ovRecentCache = sample(n => ({ ...ovRecentCache[0], model: "recent-" + n }));
    usageCostCache = { byAccount: sample(n => ({ account: "slot-" + n, costUsd: Number(n) })) };
    renderCredTable({ resetScroll: true });
    renderClientKeysTable();
    renderLogsTable({ force: true });
    renderGroupsModalList();
    renderOverviewAccounts();
    renderOvRecent();
    renderAffinityInspector(sample(n => ({ conversationKey: "conv-" + n, slotId: "slot-" + n })));
    renderUsageCost();
    for (const id of ["credTableBody", "clientKeysBody", "logsTableBody", "groupsModalList", "overviewAccountsBody", "ovRecentBody", "affinityInspectorBody", "costByAccountBody"]) verify(id);

    modelMappingsCache = sample(n => ({ external: "claude-opus-5-5-team-" + n, target: "quick-smart", enabled: true }));
    modelsCatalogCache = sample(n => ({ id: "claude-opus-5-5-team-" + n, displayName: "Team " + n, enabled: true, routeTarget: "quick-smart" }));
    upstreamModelsCache = [...upstreamModelsCache, ...sample(n => ({ id: "quick-tier-" + n, label: "QA " + n }))];
    renderModelsTable();
    renderUpstreamCatalogBlock();
    renderCkChecklist();
    verify("ckModelsChecklist");
    verify("upstreamCatalogBody");
    verify("modelsManageBody");
    const bodyId = "modelsManageBody";
    const checkbox = () => document.querySelector("#modelsManageBody tr:first-child td input");
    checkbox().click();
    step(bodyId, "first");
    checkbox().click();
    step(bodyId, "next");
    const crossPage = checkbox().checked && selectedModelIds.size === 2;
    document.getElementById("modelSelectAllCb").click();
    const selected = selectedModelIds.size;
    document.getElementById("modelClearSelBtn").click();
    step(bodyId, "last");
    modelMappingsCache.pop();
    renderModelsTable();
    const afterDeletion = read(bodyId);
    const search = document.getElementById("modelSearchInput");
    search.value = "team-1";
    search.dispatchEvent(new Event("input"));
    const filtered = document.getElementById(bodyId + "Pager").hidden && checkbox().dataset.arg.endsWith("10");
    document.getElementById("modelSelectAllCb").click();
    const filteredSelected = selectedModelIds.size;
    document.getElementById("modelClearSelBtn").click();
    search.value = "";
    search.dispatchEvent(new Event("input"));
    const afterReset = read(bodyId);
    const size = document.querySelector("#modelsManageBodyPager select");
    size.value = "20";
    size.dispatchEvent(new Event("change"));
    const resized = read(bodyId);
    size.value = "10";
    size.dispatchEvent(new Event("change"));
    step(bodyId, "next");
    document.getElementById("toastStack")?.replaceChildren();
    return { smallHidden, paged, crossPage, selected, afterDeletion, filtered, filteredSelected, afterReset, resized };
  })()`);
  for (const [id, ok] of Object.entries(pagination.paged)) assert.ok(ok, "Page 2 must display new rows for " + id);
  assert.ok(pagination.smallHidden && pagination.filtered && pagination.crossPage, JSON.stringify(pagination));
  assert.equal(pagination.selected, 31, "Select all must span every page of the filtered results");
  assert.equal(pagination.afterDeletion, "3 / 3");
  assert.equal(pagination.filteredSelected, 10, "Select all must exclude unrelated rows after filtering");
  assert.equal(pagination.afterReset, "1 / 3");
  assert.equal(pagination.resized, "1 / 2");
  await auditCurrentView("1440-zh-light-models-pagination");
  await maybeShoot("1440-zh-light-models-pagination.png");
  await setViewport(768, 920);
  await sleep(90);
  await auditCurrentView("768-zh-light-models-pagination");
  await evalJs('document.getElementById("modelsManageBodyPager").scrollIntoView({ block: "end" })');
  await maybeShoot("768-zh-light-models-pagination.png");

  await evalJs("Promise.all([loadOverview(), fetchLogs()])");
  await sleep(200);
  // ==================== 3. Regression #9 & #10: Light-Mode Trace Drawer .kv-grid Pills + Logs Signals/Search + 320px Mobile #cfgToolBridgeMode ====================
  await setViewport(1440, 900);
  await sleep(80);
  await evalJs(`(() => {
    if ((document.documentElement.getAttribute("data-theme") || "light") !== "light") {
      document.getElementById("themeToggleBtn").click();
    }
    if (!document.documentElement.lang.startsWith("en")) {
      document.getElementById("langToggleBtn").click();
    }
  })()`);
  await sleep(140);

  // (9a) UsageLedger + tapStreamWithLedger persistence of toolBridge & preloadMs, plus Live Logs & Overview #ovRecentBody .sig-row zero-clipping in EN & ZH
  {
    const ledgerTmp = path.join(userDataDir, "qa-ledger.json");
    const ledger = new UsageLedger(ledgerTmp, true);
    async function* dummyStream() {
      yield {
        type: "usage",
        metrics: { inputTokens: 1200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 90, totalTokens: 2090, resolvedModel: "claude-sonnet-4-6" },
      };
      yield { type: "text", text: "ok" };
      yield { type: "done", stopReason: "tool_use" };
    }
    const tapped = tapStreamWithLedger(
      dummyStream(),
      {
        traceId: "trace-ledger-qa",
        model: "quick-balanced-think",
        key: "team-dev",
        ip: "127.0.0.1",
        ua: "claude-code/2.0",
        protocol: "anthropic-messages",
        stream: true,
        meta: { account: "slot-01", execMode: "parked_tool_resume", usedProxy: false, startedAt: Date.now() - 250 },
      },
      {
        traceLogger: {
          getDetail: () => ({
            toolCount: 8,
            emittedToolCallsCount: 2,
            toolBridge: "native_outpost",
            preloadMs: 1180,
            hasThinking: true,
            thinkingEffort: "medium",
            recoveryEvents: ["skill_preload_retry"],
            metrics: { contextWindow: 200000, contextPercent: 18.4 },
          }),
        },
        usageLedger: ledger,
      },
    );
    for await (const _ev of tapped) {
      // consume stream
    }
    ledger.flush();
    const reloadedLedger = new UsageLedger(ledgerTmp, true);
    const recentRec = reloadedLedger.overview("today").recent[0];
    assert.equal(recentRec?.toolBridge, "native_outpost", "UsageLedger + tapStreamWithLedger must persist toolBridge");
    assert.equal(recentRec?.preloadMs, 1180, "UsageLedger + tapStreamWithLedger must persist preloadMs");
  }

  for (const sigLang of ["en", "zh"]) {
    const curSigLang = await evalJs(`document.documentElement.lang.startsWith("en") ? "en" : "zh"`);
    if (curSigLang !== sigLang) {
      await evalJs(`document.getElementById("langToggleBtn").click()`);
      await sleep(140);
    }
    const expectedRec2 = sigLang === "en" ? "Recovery ×2" : "自愈 ×2";
    for (const [tabName, tbodyId] of [["logs", "logsTableBody"], ["overview", "ovRecentBody"]]) {
      await evalJs(`document.querySelector('[data-tab="${tabName}"]').click()`);
      await sleep(100);
      const sigAudit = await evalJs(`(() => {
        const tbody = document.getElementById(${JSON.stringify(tbodyId)});
        const r1 = tbody ? tbody.querySelector('tr[data-arg="req-101"]') : null;
        const r2 = tbody ? tbody.querySelector('tr[data-arg="req-102"]') : null;
        const sigRows = tbody ? Array.from(tbody.querySelectorAll(".sig-row")) : [];
        const overflows = sigRows
          .filter((sr) => sr.scrollWidth > sr.clientWidth + 1)
          .map((sr) => ({ sw: sr.scrollWidth, cw: sr.clientWidth, text: sr.textContent.trim() }));
        const sr1 = r1 ? r1.querySelector(".sig-row") : null;
        const sr1Rect = sr1 ? sr1.getBoundingClientRect() : null;
        const ctx1 = r1 ? r1.querySelector(".sig-row .ctx-meter") : null;
        const outpostPill = r1 ? Array.from(r1.querySelectorAll(".sig-row .pill")).find((el) => el.textContent.trim() === "Outpost ×2") : null;
        const recPill = r1 ? Array.from(r1.querySelectorAll(".sig-row .pill-warn")).find((el) => el.textContent.trim() === ${JSON.stringify(expectedRec2)}) : null;
        const xmlPill = r2 ? Array.from(r2.querySelectorAll(".sig-row .pill")).find((el) => el.textContent.trim() === "XML ×1") : null;
        const recRect = recPill ? recPill.getBoundingClientRect() : null;
        const outpostRect = outpostPill ? outpostPill.getBoundingClientRect() : null;
        const modePills1 = r1 ? Array.from(r1.querySelectorAll(".pill")).map((el) => el.textContent.trim()) : [];
        return {
          sigCount: sigRows.length,
          overflows,
          ctxText: ctx1 ? ctx1.textContent.trim() : "",
          hasOutpost2: Boolean(outpostPill),
          outpostTitle: outpostPill ? outpostPill.getAttribute("title") || "" : "",
          outpostUnclipped: Boolean(outpostRect && sr1Rect && outpostRect.right <= sr1Rect.right + 1 && outpostRect.width > 20),
          hasRec2: Boolean(recPill),
          recTitle: recPill ? recPill.getAttribute("title") || "" : "",
          recUnclipped: Boolean(recRect && sr1Rect && recRect.right <= sr1Rect.right + 1 && recRect.width > 20),
          hasXml1: Boolean(xmlPill),
          modePills1,
        };
      })()`);
      assert.ok(sigAudit.sigCount >= 2, `Expected >=2 .sig-row rows in #${tbodyId} (${sigLang})`);
      assert.equal(sigAudit.overflows.length, 0, `#${tbodyId} (${sigLang}) .sig-row overflow/clipping: ${JSON.stringify(sigAudit.overflows)}`);
      assert.equal(sigAudit.ctxText, "18.4%", `#${tbodyId} (${sigLang}) req-101 must render 18.4% ctx-meter`);
      assert.equal(sigAudit.hasOutpost2, true, `#${tbodyId} (${sigLang}) req-101 must render merged 'Outpost ×2' pill`);
      assert.equal(sigAudit.outpostUnclipped, true, `#${tbodyId} (${sigLang}) 'Outpost ×2' must be fully visible inside .sig-row`);
      assert.equal(sigAudit.hasRec2, true, `#${tbodyId} (${sigLang}) req-101 must render '${expectedRec2}' pill`);
      assert.equal(sigAudit.recUnclipped, true, `#${tbodyId} (${sigLang}) '${expectedRec2}' must NOT be right-edge clipped`);
      assert.equal(sigAudit.hasXml1, true, `#${tbodyId} (${sigLang}) req-102 must render merged 'XML ×1' pill`);
      if (sigLang === "en") {
        assert.ok(sigAudit.outpostTitle.includes("Native Outpost · 1180ms"), "Outpost ×2 tooltip must include preloadMs: " + sigAudit.outpostTitle);
        assert.ok(sigAudit.recTitle.includes("Skill preload retry"), "Recovery tooltip must use sentence-case 'Skill preload retry': " + sigAudit.recTitle);
        if (tabName === "logs") {
          assert.ok(sigAudit.modePills1.includes("Tool Resume"), "Live Logs req-101 must render 'Tool Resume' for parked_tool_resume");
        }
      }
    }
  }
  // Ensure EN is active and stress-test all 6 simultaneous signals (ctx-meter + Outpost ×2 + Recovery ×2 + Warm→Cold + Default Agent + Think medium)
  if ((await evalJs(`document.documentElement.lang.startsWith("en") ? "en" : "zh"`)) !== "en") {
    await evalJs(`document.getElementById("langToggleBtn").click()`);
    await sleep(140);
  }
  await evalJs(`document.querySelector('[data-tab="logs"]').click()`);
  await sleep(80);
  const sixSignalStress = await evalJs(`(() => {
    const tbody = document.getElementById("logsTableBody");
    const origHtml = tbody.innerHTML;
    tbody.insertAdjacentHTML("afterbegin", buildRequestLogRowHtml({
      traceId: "req-stress",
      clickable: true,
      ts: Date.now(),
      isRunning: false,
      isError: false,
      httpStatus: 200,
      requestedModel: "quick-balanced-think",
      routedModel: "claude-sonnet-4-6",
      protocol: "anthropic-messages",
      stream: true,
      client: "Claude Code",
      clientKeyName: "team-dev",
      clientIp: "127.0.0.1",
      accountLabel: "acct-1@example.com",
      execMode: "parked_tool_resume",
      contextWindow: 200000,
      contextPercent: 18.4,
      emittedToolCallsCount: 2,
      toolCount: 12,
      toolBridge: "native_outpost",
      preloadMs: 1180,
      hasThinking: true,
      thinkingEffort: "medium",
      warmFallbackToCold: true,
      usedDefaultSystemAgent: true,
      recoveryEvents: ["skill_preload_retry", "native_tool_salvage"],
      inputTokens: 2600,
      cacheReadTokens: 9800,
      cacheWriteTokens: 0,
      outputTokens: 340,
      totalTokens: 12740,
    }));
    const sr = tbody.querySelector('tr[data-arg="req-stress"] .sig-row');
    const pills = sr ? Array.from(sr.querySelectorAll(".pill")).map((p) => ({ text: p.textContent.trim(), title: p.getAttribute("title") || "" })) : [];
    const res = sr ? { sw: sr.scrollWidth, cw: sr.clientWidth, pills } : null;
    tbody.innerHTML = origHtml;
    return res;
  })()`);
  assert.ok(sixSignalStress && sixSignalStress.sw <= sixSignalStress.cw + 1, "6-signal .sig-row stress row must NOT clip: " + JSON.stringify(sixSignalStress));
  assert.ok(sixSignalStress.pills.some((p) => p.text === "+3" && p.title.includes("Warm→Cold") && p.title.includes("Default Agent") && p.title.includes("Thinking (medium)")), "6-signal stress row must collapse trailing pills into +3 with full tooltip: " + JSON.stringify(sixSignalStress.pills));

  for (const [kw, expectedId] of [["outpost", "req-101"], ["xml", "req-102"]]) {
    const matchedIds = await evalJs(`(() => {
      const inp = document.getElementById("logSearchInput");
      inp.value = ${JSON.stringify(kw)};
      renderLogsTable({ force: true, resetScroll: true });
      return Array.from(document.querySelectorAll("#logsTableBody tr[data-arg]")).map((tr) => tr.getAttribute("data-arg"));
    })()`);
    assert.deepEqual(matchedIds, [expectedId], `#logSearchInput '${kw}' should match [${expectedId}], got ${JSON.stringify(matchedIds)}`);
  }
  await evalJs(`(() => {
    const inp = document.getElementById("logSearchInput");
    inp.value = "";
    renderLogsTable({ force: true, resetScroll: true });
  })()`);
  await sleep(60);

  // (9b) Trace Drawer in light mode: native_outpost .pill-blue has real blue color (NOT muted gray) & xml .kv-grid .pill has visible border
  await evalJs(`window.openTrace("req-101")`);
  await waitForSelector("#drBody .kv-grid .pill-blue");
  await sleep(40);
  const nativeDrawerCheck = await evalJs(`(() => {
    const pill = document.querySelector("#drBody .kv-grid .pill-blue");
    if (!pill) return null;
    const cs = getComputedStyle(pill);
    const m = cs.color.match(/\\d+/g) || [];
    const [r, g, b] = m.map(Number);
    return {
      text: pill.textContent.trim(),
      color: cs.color,
      display: cs.display,
      r, g, b,
      bodyText: document.getElementById("drBody").textContent,
    };
  })()`);
  assert.ok(nativeDrawerCheck, "Trace Drawer on req-101 must render .kv-grid .pill-blue");
  assert.ok(nativeDrawerCheck.text.includes("Native Outpost · 1180ms"), "Expected Native Outpost · 1180ms pill text, got: " + nativeDrawerCheck.text);
  assert.equal(nativeDrawerCheck.display, "inline-flex", "Expected .kv-grid .pill-blue display:inline-flex in light mode, got: " + nativeDrawerCheck.display);
  assert.ok(
    nativeDrawerCheck.b > nativeDrawerCheck.r + 80 && nativeDrawerCheck.r < 80,
    "Light-mode .kv-grid .pill-blue must have real blue text color (not muted gray): got " + nativeDrawerCheck.color,
  );
  assert.ok(nativeDrawerCheck.bodyText.includes("Skill preload retry"), "Trace Drawer EN must show sentence-case 'Skill preload retry'");

  await evalJs(`window.openTrace("req-102")`);
  await waitForSelector("#drBody .kv-grid .pill:not(.pill-blue)");
  await sleep(40);
  const xmlDrawerCheck = await evalJs(`(() => {
    const pill = document.querySelector("#drBody .kv-grid .pill:not(.pill-blue)");
    if (!pill) return null;
    const cs = getComputedStyle(pill);
    return {
      text: pill.textContent.trim(),
      borderTopWidth: cs.borderTopWidth,
      borderColor: cs.borderTopColor,
      bg: cs.backgroundColor,
      gridBg: getComputedStyle(document.querySelector("#drBody .kv-grid")).backgroundColor,
    };
  })()`);
  assert.ok(xmlDrawerCheck, "Trace Drawer on req-102 must render neutral .kv-grid .pill");
  assert.equal(xmlDrawerCheck.text, "XML Bridge", "Expected 'XML Bridge' pill text in EN mode, got: " + xmlDrawerCheck.text);
  assert.notEqual(xmlDrawerCheck.borderTopWidth, "0px", "Neutral .kv-grid .pill in Trace Drawer must have visible border");
  assert.notEqual(xmlDrawerCheck.bg, xmlDrawerCheck.gridBg, "Neutral .kv-grid .pill background must contrast with .kv-grid background");
  await evalJs(`window.closeTraceDrawer()`);
  await sleep(60);

  // (10) Responsive Routing & Policy gates:
  //   - 600x820 (480px–740px) switch X-alignment spread == 0.0px
  //   - 320x720 #taskLaneStatefulRow (#cfgTaskLaneStateful) unclipped (>=16px visible height) in EN & ZH
  //   - 320x720 .c-sel-menu clamped left >= 8 (never negative left < 0)
  //   - Dynamic non-preset #cfgTaskLaneToolSpecEvery custom option re-translates across ZH <-> EN toggles
  stateSettings.taskLaneToolSpecEvery = 8;
  await setViewport(600, 820);
  await sleep(100);
  await evalJs(`(async () => {
    document.querySelector('[data-tab="routing"]').click();
    const cb = document.getElementById("cfgTaskLaneEnabled");
    if (cb && !cb.checked) {
      cb.checked = true;
      cb.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const ov = await fetch("/v1/admin/overview").then((r) => r.json());
    renderAll(ov);
  })()`);
  await sleep(140);
  const midViewportSwitchSpread = await evalJs(`(() => {
    const pane = document.getElementById("pane-routing");
    const switches = Array.from(pane.querySelectorAll(".setting-row > label.switch"))
      .filter((el) => {
        const row = el.closest(".setting-row");
        if (!row || row.classList.contains("is-collapsed")) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    const rights = switches.map((el) => Math.round(el.getBoundingClientRect().right * 10) / 10);
    return {
      count: rights.length,
      rights,
      spread: rights.length >= 2 ? Math.round((Math.max(...rights) - Math.min(...rights)) * 10) / 10 : 0,
    };
  })()`);
  assert.ok(midViewportSwitchSpread.count >= 3, "Expected >=3 visible .setting-row > .switch rows at 600x820");
  assert.equal(midViewportSwitchSpread.spread, 0, "600x820 .setting-row > .switch X-alignment spread must be 0.0px: " + JSON.stringify(midViewportSwitchSpread));

  await setViewport(320, 720);
  await sleep(120);
  await evalJs(`document.querySelector('[data-tab="routing"]').click()`);
  await sleep(120);
  for (const lang of ["en", "zh"]) {
    const curL = await evalJs(`document.documentElement.lang.startsWith("en") ? "en" : "zh"`);
    if (curL !== lang) {
      await evalJs(`(() => {
        const ts = document.getElementById("toastStack");
        if (ts) ts.innerHTML = "";
        document.getElementById("langToggleBtn").click();
      })()`);
      await sleep(160);
    }

    // Verify #taskLaneStatefulRow (#cfgTaskLaneStateful) is NOT clipped, switches stay right-aligned, .c-sel-menu has left >= 8, and custom turns option translates
    const narrowAudit = await evalJs(`(() => {
      const subrow = document.getElementById("taskLaneStatefulRow");
      const statefulInp = document.getElementById("cfgTaskLaneStateful");
      const statefulSw = statefulInp ? statefulInp.closest(".switch") : null;
      const sr = subrow ? subrow.getBoundingClientRect() : null;
      const swr = statefulSw ? statefulSw.getBoundingClientRect() : null;
      const visTop = sr && swr ? Math.max(sr.top, swr.top) : 0;
      const visBottom = sr && swr ? Math.min(sr.bottom, swr.bottom) : 0;

      const pane = document.getElementById("pane-routing");
      const switches = Array.from(pane.querySelectorAll(".setting-row > label.switch")).filter((el) => {
        const row = el.closest(".setting-row");
        if (!row || row.classList.contains("is-collapsed")) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const rights = switches.map((el) => Math.round(el.getBoundingClientRect().right * 10) / 10);
      const switchSpread = rights.length >= 2 ? Math.round((Math.max(...rights) - Math.min(...rights)) * 10) / 10 : 0;

      const bridgeSel = document.getElementById("cfgToolBridgeMode");
      const trig = bridgeSel && bridgeSel._cSelTrigger;
      if (trig) trig.click();
      const menu = document.getElementById("cSelMenu");
      const mr = menu ? menu.getBoundingClientRect() : null;
      const menuOpen = Boolean(menu && menu.classList.contains("open"));
      if (trig && menuOpen) trig.click();

      const everySel = document.getElementById("cfgTaskLaneToolSpecEvery");
      const customOpt = everySel ? everySel.querySelector('option[value="8"]') : null;
      const everyLbl = everySel && everySel._cSelLbl ? everySel._cSelLbl.textContent.trim() : "";

      return {
        subrowCollapsed: subrow ? subrow.classList.contains("is-collapsed") : true,
        subrowBottom: sr ? sr.bottom : 0,
        swBottom: swr ? swr.bottom : 0,
        visibleSwitchHeight: Math.max(0, visBottom - visTop),
        switchSpread,
        menuOpen,
        menuLeft: mr ? mr.left : -999,
        menuRight: mr ? mr.right : 9999,
        customTurnsAttr: customOpt ? customOpt.getAttribute("data-custom-turns") : "",
        customOptText: customOpt ? customOpt.textContent.trim() : "",
        everyLbl,
      };
    })()`);
    assert.equal(narrowAudit.subrowCollapsed, false, `320x720 (${lang}) #taskLaneStatefulRow must be expanded when #cfgTaskLaneEnabled is checked`);
    assert.ok(
      narrowAudit.swBottom <= narrowAudit.subrowBottom + 0.5 && narrowAudit.visibleSwitchHeight >= 16,
      `320x720 (${lang}) #cfgTaskLaneStateful clipped inside #taskLaneStatefulRow: ${JSON.stringify(narrowAudit)}`,
    );
    assert.equal(narrowAudit.switchSpread, 0, `320x720 (${lang}) .setting-row > .switch X-alignment spread must be 0.0px: ${JSON.stringify(narrowAudit)}`);
    assert.equal(narrowAudit.menuOpen, true, `320x720 (${lang}) #cSelMenu must open on trigger click`);
    assert.ok(
      narrowAudit.menuLeft >= 7.5 && narrowAudit.menuRight <= 320.5,
      `320x720 (${lang}) .c-sel-menu out of bounds (negative left or right overflow): left=${narrowAudit.menuLeft}, right=${narrowAudit.menuRight}`,
    );
    assert.equal(narrowAudit.customTurnsAttr, "8", "Custom #cfgTaskLaneToolSpecEvery option must carry data-custom-turns='8'");
    const expectedTurnsLabel = lang === "en" ? "Every 8 Turns" : "每 8 轮重发";
    assert.equal(narrowAudit.customOptText, expectedTurnsLabel, `Custom turns <option> failed to translate (${lang})`);
    assert.equal(narrowAudit.everyLbl, expectedTurnsLabel, `Custom turns select trigger label failed to translate (${lang})`);
    for (const modeVal of ["native", "xml", "auto"]) {
      const mobileRoutingCheck = await evalJs(`(() => {
        const sel = document.getElementById("cfgToolBridgeMode");
        if (!sel) return { missing: true };
        sel.value = ${JSON.stringify(modeVal)};
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        const wrap = sel._cSelWrap || sel.parentElement;
        const trig = sel._cSelTrigger || sel;
        const wr = wrap.getBoundingClientRect();
        const trRect = trig.getBoundingClientRect();
        const hint = document.getElementById("toolBridgeModeHint")?.textContent.trim() || "";
        const cjkLeaks = [];
        if (${JSON.stringify(lang === "en")}) {
          const isVis = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const walker = document.createTreeWalker(document.getElementById("pane-routing"), NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const p = node.parentElement;
            if (!p || !isVis(p)) continue;
            const t = (node.nodeValue || "").trim();
            if (t && /[\\u4e00-\\u9fff]/.test(t)) cjkLeaks.push(t.slice(0, 40));
          }
        }
        return {
          vw: window.innerWidth,
          docSw: document.documentElement.scrollWidth,
          wrapLeft: wr.left,
          wrapRight: wr.right,
          trigSw: trig.scrollWidth,
          trigCw: trig.clientWidth,
          hint,
          cjkLeaks,
        };
      })()`);
      assert.ok(!mobileRoutingCheck.missing, "#cfgToolBridgeMode must exist in Routing & Policy");
      assert.ok(
        mobileRoutingCheck.docSw <= mobileRoutingCheck.vw + 1,
        `320px (${lang}, mode=${modeVal}) horizontal overflow: scrollWidth=${mobileRoutingCheck.docSw} > vw=${mobileRoutingCheck.vw}`,
      );
      assert.ok(
        mobileRoutingCheck.wrapLeft >= 0 && mobileRoutingCheck.wrapRight <= mobileRoutingCheck.vw + 1,
        `320px (${lang}, mode=${modeVal}) #cfgToolBridgeMode clipped outside viewport: left=${mobileRoutingCheck.wrapLeft}, right=${mobileRoutingCheck.wrapRight}`,
      );
      assert.equal(
        mobileRoutingCheck.cjkLeaks.length,
        0,
        `320px EN (mode=${modeVal}) CJK leak in #pane-routing: ${JSON.stringify(mobileRoutingCheck.cjkLeaks)}`,
      );
      if (modeVal === "native") {
        assert.ok(
          lang === "en"
            ? mobileRoutingCheck.hint.includes("non-OAuth credentials fail fast instead of falling back to XML")
            : mobileRoutingCheck.hint.includes("直接报错而非回退 XML"),
          `TOOL_BRIDGE_MODE=native hint mismatch (${lang}): ${mobileRoutingCheck.hint}`,
        );
      }
    }
  }

  const unscopedQuotaCalls = quotaCalls.filter((c) => c.slotIds.length === 0).length;
  assert.equal(unscopedQuotaCalls, 0, "Expected 0 unscoped /v1/quota calls across entire QA run, got " + unscopedQuotaCalls);

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(
    JSON.stringify(
      {
        verdict: issues.length === 0 && consoleErrors.length === 0 && unscopedQuotaCalls === 0 ? "PASS" : "FAIL",
        statesChecked,
        regressionsVerified: 21,
        paginatedLists: Object.keys(pagination.paged).length,
        unscopedQuotaCalls,
        viewports: ["2360x1280", "1440x900", "1024x820", "768x920", "320x720"],
        languages: ["zh-CN", "en"],
        themes: ["light", "dark"],
        copiedAiMarkdownBytes: Buffer.byteLength(copiedZhMd, "utf8"),
        consoleErrors,
        issues,
        elapsedSec: Number(elapsedSec),
      },
      null,
      2,
    ),
  );

  assert.equal(consoleErrors.length, 0, "Console/runtime errors detected: " + JSON.stringify(consoleErrors));
  assert.equal(issues.length, 0, "UI geometry/overflow/i18n regressions detected: " + JSON.stringify(issues, null, 2));
} finally {
  if (browserWs?.readyState === WebSocket.OPEN) {
    const closed = new Promise((resolve) => browserWs.once("close", resolve));
    browserWs.send(JSON.stringify({ id: ++msgId, method: "Browser.close" }));
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  }
  browserWs?.terminate();
  server.close();
  server.closeAllConnections();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    if (chrome.kill("SIGKILL")) await exited;
  }
  try {
    await fs.promises.rm(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch (error) {
    console.warn("Failed to remove Chrome test profile:", error.message);
  }
}
