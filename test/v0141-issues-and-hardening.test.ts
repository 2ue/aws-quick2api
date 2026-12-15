import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearAllScheduledAnchorCaches,
  ensureScheduledAnchor,
  forgetScheduledAnchor,
  formatScheduledAnchorName,
  isGatewayAnchorName,
  normalizeScheduledAnchorThinkingEffort,
  TASK_LANE_ANCHOR_PROMPT,
} from "../src/aws-quick/scheduled-anchor.js";
import {
  isRetryableBuiltInContentFilterError,
  isStochasticContentFilterError,
  parseContentFilterFallbackModels,
  resolveContentFilterFallbackModel,
} from "../src/core/engine/failover-policy.js";
import { executeTurnWithPoolCore, type TurnFailoverDeps } from "../src/core/engine/turn-failover.js";
import { prepareTurnPrompts } from "../src/core/engine/turn-preparation.js";
import { borrowWarmOrEditBranch } from "../src/core/engine/turn-ws-dialer.js";
import { UpstreamKeyPool } from "../src/core/key-pool.js";
import { defaultPromptPipeline } from "../src/core/prompt-pipeline.js";
import {
  buildContentFilterError,
  CLEAN_CLIENT_CONTENT_FILTER_MESSAGE,
} from "../src/core/stream/stream-error-classifier.js";
import {
  extractCompactWorkspaceEnvironment,
  extractWhitelistClientSystemPrompt,
} from "../src/core/system-prompt-strategies.js";
import { buildToolBridgePrompt } from "../src/core/tool-bridge.js";
import { GatewayError, type GatewayStreamEvent, type ParsedProtocolTurn } from "../src/core/types.js";
import {
  isLikelySoftRefusal,
  isPseudo200ContentFilterPrefix,
  isPseudo200ContentFilterText,
} from "../src/core/upstream-errors.js";
import { WarmSessionPool } from "../src/core/warm-session-pool.js";
import { anthropicMessagesAdapter, formatAnthropicError } from "../src/protocols/anthropic.js";
import { openAiChatAdapter } from "../src/protocols/openai-chat.js";
import { openAiResponsesAdapter } from "../src/protocols/openai-responses.js";
import { formatOpenAiError } from "../src/protocols/openai-shared.js";
import { createGatewayServer } from "../src/server.js";

function makeBaseTurn(overrides: Partial<ParsedProtocolTurn> = {}): ParsedProtocolTurn {
  return {
    requestedModel: "quick-opus55",
    rawBody: {},
    fullTranscriptText: "Hello",
    images: [],
    tools: [],
    toolChoice: "auto",
    trailingToolResults: [],
    stream: false,
    estimatedInputTokens: 20,
    ...overrides,
  };
}

async function* eventsFromArray(items: GatewayStreamEvent[]): AsyncGenerator<GatewayStreamEvent> {
  for (const item of items) yield item;
}

describe("v0.1.41 Issue #29 — Content Filter Official Refusal & Recovery", () => {
  it("broadens pseudo-200 content-filter prefix and full-text matching without false positives", () => {
    const positives = [
      "That content did not pass our automated check. Try asking again - a small rephrase usually helps.",
      "The model's content filter stopped this reply. Rephrase, or start a new chat.",
      "Content filter stopped this reply.",
      "该内容未通过我们的自动检查。请重新措辞或开启新对话。",
      "模型的内容过滤器已停止此回复。",
      "Nội dung này không vượt qua kiểm tra tự động của chúng tôi.",
      "Bộ lọc nội dung của mô hình đã dừng câu trả lời này.",
    ];
    for (const s of positives) {
      assert.equal(isPseudo200ContentFilterText(s), true, `expected match for: ${s}`);
      assert.equal(isPseudo200ContentFilterPrefix(s.slice(0, 12)), true, `expected prefix holdback for: ${s}`);
    }

    const negatives = [
      "Here is how a content filter works in a web proxy.",
      "Let's discuss automated checks in GitHub Actions.",
      "我们可以实现一个内容过滤器来检测违禁词。",
    ];
    for (const s of negatives) {
      assert.equal(isPseudo200ContentFilterText(s), false, `unexpected match for: ${s}`);
    }
  });

  it("preserves upstreamDetail for failover classification even when clientSafe strips message", () => {
    const builtInClean = buildContentFilterError(
      "BUILT_IN | The model's content filter stopped this reply. Rephrase, or start a new chat.",
      true,
      { clientSafe: true },
    );
    assert.equal(builtInClean.message, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);
    assert.ok(!builtInClean.message.includes("[upstream:"));
    assert.ok(builtInClean.upstreamDetail?.includes("BUILT_IN"));
    assert.equal(isRetryableBuiltInContentFilterError(builtInClean), true);

    const pseudo200 = buildContentFilterError("automated check", false, {
      isPseudo200: true,
      clientSafe: true,
    });
    assert.equal(pseudo200.isPseudo200ContentFilter, true);
    assert.equal(isRetryableBuiltInContentFilterError(pseudo200), true);
    assert.equal(isStochasticContentFilterError(pseudo200), true);

    const hardGuardrail = buildContentFilterError(
      "GUARDRAIL_BLOCKED | BUILT_IN | That content did not pass our automated check.",
      true,
      { clientSafe: true },
    );
    assert.equal(isRetryableBuiltInContentFilterError(hardGuardrail), false);

    const dlp = buildContentFilterError("BUILT_IN | DLP policy violation - try asking again", true, {
      clientSafe: true,
    });
    assert.equal(isRetryableBuiltInContentFilterError(dlp), false);
  });

  it("parses and resolves CONTENT_FILTER_FALLBACK_MODELS chains without cycles", () => {
    const map = parseContentFilterFallbackModels(
      "quick-opus55:quick-balanced|quick-fast, quick-smart->quick-balanced; *:quick-fast",
    );
    const tried = new Set<string>(["quick-opus55"]);
    assert.equal(resolveContentFilterFallbackModel("quick-opus55", map, tried), "quick-balanced");
    tried.add("quick-balanced");
    assert.equal(resolveContentFilterFallbackModel("quick-opus55", map, tried), "quick-fast");
    tried.add("quick-fast");
    assert.equal(resolveContentFilterFallbackModel("quick-opus55", map, tried), undefined);

    assert.equal(resolveContentFilterFallbackModel("unknown-model", map, new Set(["unknown-model"])), "quick-fast");
  });

  it("emits official refusal structures across OpenAI Chat, Anthropic Messages, and OpenAI Responses (pre-text and mid-stream)", async () => {
    const turn = makeBaseTurn({ requestedModel: "quick-balanced" });
    const preTextEvents: GatewayStreamEvent[] = [
      { type: "done", stopReason: "content_filter", refusalText: CLEAN_CLIENT_CONTENT_FILTER_MESSAGE },
    ];
    const midStreamEvents: GatewayStreamEvent[] = [
      { type: "text", text: "Partial answer before stop." },
      { type: "done", stopReason: "content_filter", refusalText: CLEAN_CLIENT_CONTENT_FILTER_MESSAGE },
    ];

    // 1. OpenAI Chat (non-stream & stream)
    const chatPre = await openAiChatAdapter.collectJson(eventsFromArray(preTextEvents), turn);
    const chatPreChoice = (chatPre.choices as Array<Record<string, unknown>>)[0]!;
    assert.equal(chatPreChoice.finish_reason, "content_filter");
    assert.equal((chatPreChoice.message as Record<string, unknown>).content, null);
    assert.equal((chatPreChoice.message as Record<string, unknown>).refusal, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);

    const chatMid = await openAiChatAdapter.collectJson(eventsFromArray(midStreamEvents), turn);
    const chatMidChoice = (chatMid.choices as Array<Record<string, unknown>>)[0]!;
    assert.equal(chatMidChoice.finish_reason, "content_filter");
    assert.equal((chatMidChoice.message as Record<string, unknown>).content, "Partial answer before stop.");
    assert.equal((chatMidChoice.message as Record<string, unknown>).refusal, undefined);

    let chatSse = "";
    for await (const chunk of openAiChatAdapter.streamSse(eventsFromArray(preTextEvents), { ...turn, stream: true })) {
      chatSse += chunk;
    }
    assert.ok(chatSse.includes(`"refusal":${JSON.stringify(CLEAN_CLIENT_CONTENT_FILTER_MESSAGE)}`));
    assert.ok(chatSse.includes(`"finish_reason":"content_filter"`));
    assert.ok(chatSse.includes("data: [DONE]"));

    // 2. Anthropic Messages (non-stream & stream)
    const antPre = await anthropicMessagesAdapter.collectJson(eventsFromArray(preTextEvents), turn);
    assert.equal(antPre.stop_reason, "refusal");
    assert.equal(((antPre.content as Array<Record<string, unknown>>)[0]!).text, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);

    let antSse = "";
    for await (const chunk of anthropicMessagesAdapter.streamSse(eventsFromArray(preTextEvents), { ...turn, stream: true })) {
      antSse += chunk;
    }
    assert.ok(antSse.includes(`"stop_reason":"refusal"`));
    assert.ok(antSse.includes(`"text_delta"`));
    assert.ok(antSse.includes("event: message_stop"));

    let antMidSse = "";
    for await (const chunk of anthropicMessagesAdapter.streamSse(eventsFromArray(midStreamEvents), { ...turn, stream: true })) {
      antMidSse += chunk;
    }
    assert.ok(antMidSse.includes("Partial answer before stop."));
    assert.ok(antMidSse.includes(`"stop_reason":"refusal"`));
    assert.ok(!antMidSse.includes("event: error"));

    // 3. OpenAI Responses (non-stream & stream)
    const respPre = await openAiResponsesAdapter.collectJson(eventsFromArray(preTextEvents), turn);
    assert.equal(respPre.status, "incomplete");
    assert.deepEqual(respPre.incomplete_details, { reason: "content_filter" });
    const respMsg = (respPre.output as Array<Record<string, unknown>>)[0]!;
    assert.equal(((respMsg.content as Array<Record<string, unknown>>)[0]!).type, "refusal");

    let respSse = "";
    for await (const chunk of openAiResponsesAdapter.streamSse(eventsFromArray(preTextEvents), { ...turn, stream: true })) {
      respSse += chunk;
    }
    assert.ok(respSse.includes("event: response.refusal.delta"));
    assert.ok(respSse.includes("event: response.incomplete"));
    assert.ok(respSse.includes(`"reason":"content_filter"`));
    assert.ok(!respSse.includes("event: response.failed"));
  });

  it("formats official OpenAI content_policy_violation and clean Anthropic message when CLIENT_SAFE_FILTER_ERROR=true", () => {
    const prev = process.env.CLIENT_SAFE_FILTER_ERROR;
    try {
      process.env.CLIENT_SAFE_FILTER_ERROR = "true";
      const err = new GatewayError("internal [upstream: secret]", 400, "content_filter");
      const oai = formatOpenAiError(err) as { error: { code: string; message: string; type: string } };
      assert.equal(oai.error.code, "content_policy_violation");
      assert.equal(oai.error.type, "invalid_request_error");
      assert.equal(oai.error.message, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);

      const ant = formatAnthropicError(err) as { error: { message: string } };
      assert.equal(ant.error.message, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);
    } finally {
      if (prev === undefined) delete process.env.CLIENT_SAFE_FILTER_ERROR;
      else process.env.CLIENT_SAFE_FILTER_ERROR = prev;
    }
  });

  it("executeTurnWithPoolCore performs model fallback before text without cooling account, and returns official refusal when exhausted", async () => {
    const prevSafe = process.env.CLIENT_SAFE_FILTER_ERROR;
    const prevFb = process.env.CONTENT_FILTER_FALLBACK_MODELS;
    const prevBuiltIn = process.env.RETRY_BUILTIN_CONTENT_FILTER;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-v0141-pool-"));
    try {
      process.env.CLIENT_SAFE_FILTER_ERROR = "true";
      process.env.CONTENT_FILTER_FALLBACK_MODELS = "quick-opus55:quick-balanced";
      process.env.RETRY_BUILTIN_CONTENT_FILTER = "false";

      const keyPool = new UpstreamKeyPool({
        quickTokens: ["local-outpost"],
        disabledQuickTokens: [],
        keyLabels: {},
        keyProxies: {},
        keyAddedAt: {},
        keyAutoDisabled: {},
        keyCooldownMs: 30_000,
        lbStrategy: "quota-aware",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 3_600_000,
        autoDisableExhaustedKeys: true,
        incognitoMode: true,
        dataDir: tmpDir,
      });

      const warmPool = new WarmSessionPool({ warmSessionTtlMs: 60_000, maxWarmSessions: 16 });
      const triedModels: string[] = [];
      const deps: TurnFailoverDeps = {
        warmPool,
        autoEnsureCodingAgent: false,
        getAutoEnsureFailure: () => undefined,
        ensureCodingAgentForKey: async () => undefined,
        scheduleStandbyWarmup: () => {},
        async *executeTurnWithLease(turn) {
          triedModels.push(turn.requestedModel);
          if (turn.requestedModel === "quick-opus55") {
            yield { type: "thinking", text: "checking request..." };
            throw buildContentFilterError("GUARDRAIL_BLOCKED | policy", true);
          }
          yield { type: "text", text: "Fallback balanced answer" };
          yield { type: "done", stopReason: "stop" };
        },
      };

      const collected: GatewayStreamEvent[] = [];
      for await (const ev of executeTurnWithPoolCore(
        deps,
        makeBaseTurn({ requestedModel: "quick-opus55", stream: true }),
        keyPool,
      )) {
        collected.push(ev);
      }
      assert.deepEqual(triedModels, ["quick-opus55", "quick-balanced"]);
      assert.ok(collected.some((e) => e.type === "text" && e.text === "Fallback balanced answer"));
      // Account must remain healthy (zero cooldown)
      assert.equal(keyPool.statusSnapshot()[0]!.healthy, true);

      // Now test exhausted content filter -> official refusal event instead of HTTP 400 throw
      const alwaysFilterDeps: TurnFailoverDeps = {
        ...deps,
        async *executeTurnWithLease() {
          throw buildContentFilterError("GUARDRAIL_BLOCKED | policy", true);
        },
      };
      const refusedEvents: GatewayStreamEvent[] = [];
      for await (const ev of executeTurnWithPoolCore(
        alwaysFilterDeps,
        makeBaseTurn({ requestedModel: "quick-balanced", stream: true }),
        keyPool,
      )) {
        refusedEvents.push(ev);
      }
      const doneEv = refusedEvents.find((e) => e.type === "done");
      assert.ok(doneEv && doneEv.type === "done");
      assert.equal(doneEv.stopReason, "content_filter");
      assert.equal(doneEv.refusalText, CLEAN_CLIENT_CONTENT_FILTER_MESSAGE);

      warmPool.disposeAll();
      keyPool.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevSafe === undefined) delete process.env.CLIENT_SAFE_FILTER_ERROR;
      else process.env.CLIENT_SAFE_FILTER_ERROR = prevSafe;
      if (prevFb === undefined) delete process.env.CONTENT_FILTER_FALLBACK_MODELS;
      else process.env.CONTENT_FILTER_FALLBACK_MODELS = prevFb;
      if (prevBuiltIn === undefined) delete process.env.RETRY_BUILTIN_CONTENT_FILTER;
      else process.env.RETRY_BUILTIN_CONTENT_FILTER = prevBuiltIn;
    }
  });
});

describe("v0.1.41 Issue #30 — OS/Shell Preservation & Linux Refusal Guard", () => {
  it("preserves <environment_details>, prose OS/shell lines, and Workspace Environment across whitelist & forceStripSystemPrompt", () => {
    const ideSys = [
      "You are Cline, an interactive coding assistant with bash and read_file tools.",
      "The user is running Windows 11 with PowerShell 7.",
      "操作系统：Windows 11",
      "默认终端：pwsh.exe",
      "<environment_details>",
      "Operating System: Windows 11",
      "Default Shell: C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "Current Working Directory: C:\\Users\\dev\\repo",
      "</environment_details>",
    ].join("\n");

    const env = extractCompactWorkspaceEnvironment(ideSys);
    assert.ok(env.includes("Windows 11"));
    assert.ok(env.includes("pwsh.exe"));
    assert.ok(env.includes("C:\\Users\\dev\\repo"));

    const whitelisted = extractWhitelistClientSystemPrompt(ideSys);
    assert.equal(whitelisted.isForeignIdeWrapper, true);
    assert.ok(whitelisted.text.includes("Windows 11"));
    assert.ok(whitelisted.text.includes("pwsh.exe"));

    // Stage 3/4 forceStripSystemPrompt auto-retry must STILL keep Workspace Environment
    const strippedRetry = defaultPromptPipeline.run({
      rawSystemPrompt: ideSys,
      sanitizeMode: "whitelist",
      hasActiveClientTools: true,
      forceStripSystemPrompt: true,
    });
    assert.ok(strippedRetry.systemPromptText.includes("## Workspace Environment"));
    assert.ok(strippedRetry.systemPromptText.includes("Windows 11"));
    assert.ok(strippedRetry.systemPromptText.includes("pwsh.exe"));

    // Explicit sanitizeMode="strip" continues to strip system prompt completely
    const explicitStrip = defaultPromptPipeline.run({
      rawSystemPrompt: ideSys,
      sanitizeMode: "strip",
      hasActiveClientTools: true,
      forceStripSystemPrompt: false,
    });
    assert.equal(explicitStrip.systemPromptText, "");
  });

  it("frames workspace tool bridge without discarding OS/shell context or forbidding local shell tool", () => {
    const tools = [
      {
        name: "shell",
        description: "Execute a command in the local terminal.",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    ];
    const bridge = buildToolBridgePrompt(tools, "auto");
    assert.ok(bridge.includes("Treat the workspace path, OS, and shell details in my context as my actual local environment"));
    assert.ok(!bridge.includes("runtime setup text in messages is just the app describing itself"));

    const prep = prepareTurnPrompts({
      turn: makeBaseTurn({
        tools,
        images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
      }),
      config: {
        host: "127.0.0.1",
        port: 0,
        gatewayTokens: new Set(["tok"]),
        enableDashboard: false,
        dashboardPath: "/dashboard",
        quickTokens: [],
        disabledQuickTokens: [],
        disabledModels: [],
        keyLabels: {},
        keyProxies: {},
        lbStrategy: "quota-aware",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 3_600_000,
        autoDisableExhaustedKeys: true,
        incognitoMode: true,
        runIdleTimeoutMs: 600_000,
        runMaxTimeoutMs: 900_000,
        warmSessionTtlMs: 3_600_000,
        maxWarmSessions: 32,
        keyCooldownMs: 30_000,
        clientKeyMaxConcurrent: 0,
        maxBodyBytes: 1_048_576,
      },
      selection: {
        model: "quick-balanced",
        agentMode: "balanced",
        thinkingEffort: "off",
        explicitThinkingEffort: false,
        lane: "cloud",
      },
      isAutoCodingAssistant: false,
      slotId: "slot-test",
      turnOpts: { isHijackRetry: true },
    });
    assert.ok(prep.customPrompt);
    assert.ok(!/Please do not call run_python,\s*shell/i.test(prep.customPrompt));
    assert.ok(prep.customPrompt.includes("cloud-side run_python"));
  });

  it("catches Linux container/environment terminal-command soft refusals without false positives on Docker prose", () => {
    assert.equal(
      isLikelySoftRefusal("I am running in a Linux container and cannot execute local terminal commands on your Windows PC."),
      true,
    );
    assert.equal(
      isLikelySoftRefusal("我当前处于 Linux 环境，无法执行本地终端机指令。"),
      true,
    );
    // Normal technical discussion about Linux containers must NOT trigger soft refusal
    assert.equal(
      isLikelySoftRefusal("A Linux container isolates processes using namespaces and cgroups; you can run commands inside it with docker exec."),
      false,
    );
    assert.equal(
      isLikelySoftRefusal("Your app runs in a Linux container, so it cannot run PowerShell commands directly."),
      false,
    );
    // Generic `System: You are ...` persona line must NOT be preserved by workspace env extractor
    const strippedPersona = extractCompactWorkspaceEnvironment("System: You are a helpful coding assistant\nOS Version: Windows 11");
    assert.equal(strippedPersona.includes("helpful coding assistant"), false);
    assert.equal(strippedPersona.includes("Windows 11"), true);
    // Polite client-tool approval guidance must stay protected
    assert.equal(
      isLikelySoftRefusal("我运行在云端，需要通过你的本地客户端工具审批后才能执行终端命令。"),
      false,
    );
  });
});

describe("v0.1.41+ Task Lane lazy scheduled thinking anchors (off/medium/high) and legacy monitor cleanup compat", () => {
  it("normalizes scheduled anchor thinkingEffort, formats anchor names, and matches current + legacy gateway anchor names", () => {
    assert.equal(normalizeScheduledAnchorThinkingEffort(undefined), "off");
    assert.equal(normalizeScheduledAnchorThinkingEffort(""), "off");
    assert.equal(normalizeScheduledAnchorThinkingEffort("off"), "off");
    assert.equal(normalizeScheduledAnchorThinkingEffort("bogus"), "off");
    assert.equal(normalizeScheduledAnchorThinkingEffort("low"), "medium");
    assert.equal(normalizeScheduledAnchorThinkingEffort("medium"), "medium");
    assert.equal(normalizeScheduledAnchorThinkingEffort("HIGH"), "high");
    assert.equal(normalizeScheduledAnchorThinkingEffort("max"), "high");

    assert.equal(formatScheduledAnchorName("q2a-opus-anchor", "off"), "q2a-opus-anchor");
    assert.equal(formatScheduledAnchorName("q2a-opus-anchor", "medium"), "q2a-opus-anchor-medium");
    assert.equal(formatScheduledAnchorName("q2a-opus-anchor", "high"), "q2a-opus-anchor-high");

    assert.equal(isGatewayAnchorName("q2a-opus-anchor"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-medium"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-high"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-low"), false);
    assert.equal(isGatewayAnchorName("opus-proxy-slot0"), true);
    // Legacy v0.1.41 monitor anchors still recognized for cloud-session cleanup
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-smart"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-balanced"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-smart-high"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-smart-low"), true);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-smart-off"), false);
    assert.equal(isGatewayAnchorName("q2a-opus-anchor-monitor-smart-bogus"), false);
    assert.equal(isGatewayAnchorName("user-custom-routine"), false);
  });

  it("lazily provisions scheduled anchors per thinkingEffort (off/medium/high), caches distinctly, and repairs drifted thinking_effort", async () => {
    clearAllScheduledAnchorCaches();
    const agents: Array<Record<string, unknown>> = [
      {
        id: "ag-base-off",
        name: "q2a-opus-anchor",
        type: "scheduled",
        model: "smart",
        visible: true,
        enabled: true,
        use_memory: false,
        thinking_effort: "off",
        prompt_override: TASK_LANE_ANCHOR_PROMPT,
        tool_policy: { rules: [], default: "deny" },
        skill_mode: "none",
      },
      {
        id: "ag-med-drifted",
        name: "q2a-opus-anchor-medium",
        type: "scheduled",
        model: "smart",
        visible: true,
        enabled: true,
        use_memory: false,
        thinking_effort: "off",
        prompt_override: TASK_LANE_ANCHOR_PROMPT,
        tool_policy: { rules: [], default: "deny" },
        skill_mode: "none",
      },
    ];
    const rpcCalls: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const outer = JSON.parse(String(init?.body || "{}")) as {
        eventBody?: { invokeAgent?: { body?: string | Record<string, unknown> } };
        type?: string;
        payload?: Record<string, unknown>;
      };
      const rawInner = outer.eventBody?.invokeAgent?.body;
      const parsed = (typeof rawInner === "string" ? JSON.parse(rawInner) : (rawInner ?? outer)) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      const wrapRpc = (frames: unknown[]) =>
        new Response(
          JSON.stringify({ eventResponse: { invokeAgentResponse: { statusCode: 200, body: { frames } } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      rpcCalls.push({ type: parsed.type || "", payload: parsed.payload || {} });
      if (parsed.type === "get_agent_configs") {
        return wrapRpc([{ type: "agent_configs", payload: { agents, has_more: false } }]);
      }
      if (parsed.type === "update_agent_config") {
        const p = parsed.payload || {};
        const target = agents.find((a) => a.id === p.agent_id);
        if (target && p.updates && typeof p.updates === "object") {
          Object.assign(target, p.updates);
        }
        return wrapRpc([{ type: "agent_config_updated", payload: { success: true } }]);
      }
      if (parsed.type === "create_agent") {
        const p = parsed.payload || {};
        const newId = `ag-created-${agents.length + 1}`;
        agents.push({ id: newId, ...p });
        return wrapRpc([{ type: "agent_config_updated", payload: { success: true, agent: { id: newId } } }]);
      }
      return wrapRpc([]);
    }) as typeof globalThis.fetch;

    const fakeCred = {
      accessToken: "tok",
      refreshToken: "ref",
      clientId: "cid-scheduled-effort-test",
      clientSecret: "sec",
      region: "us-east-1",
      issuerUrl: "https://oidc.us-east-1.amazonaws.com",
      wsHost: "example.quick.aws.test",
      expiresAt: Date.now() + 3_600_000,
    };

    try {
      // 1. Default non-thinking call reuses base `q2a-opus-anchor` (`off`) without RPC updates
      const offRes = await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "off" });
      assert.equal(offRes.agentId, "ag-base-off");
      assert.equal(offRes.created, false);
      assert.equal(offRes.repaired, false);

      // 2. `low` normalizes to `medium`, finds drifted `q2a-opus-anchor-medium` and repairs thinking_effort -> "medium"
      const medRes = await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "low" });
      assert.equal(medRes.agentId, "ag-med-drifted");
      assert.equal(medRes.repaired, true);
      const repairCall = rpcCalls.find((c) => c.type === "update_agent_config");
      assert.equal((repairCall?.payload.updates as Record<string, unknown>)?.thinking_effort, "medium");

      // 3. `max` caps to `high`, lazily creating `q2a-opus-anchor-high` with `type: "scheduled"` & `thinking_effort: "high"`
      const highRes = await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "max" });
      assert.equal(highRes.created, true);
      assert.equal(highRes.name, "q2a-opus-anchor-high");
      const createCall = rpcCalls.find((c) => c.type === "create_agent");
      assert.equal(createCall?.payload.type, "scheduled");
      assert.equal(createCall?.payload.name, "q2a-opus-anchor-high");
      assert.equal(createCall?.payload.thinking_effort, "high");

      // 4. All 3 effort slots hit cache independently without new RPCs
      const beforeCount = rpcCalls.length;
      assert.equal((await ensureScheduledAnchor(fakeCred)).agentId, "ag-base-off");
      assert.equal((await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "medium" })).agentId, "ag-med-drifted");
      assert.equal((await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "high" })).agentId, highRes.agentId);
      assert.equal(rpcCalls.length, beforeCount);

      // 5. forgetScheduledAnchor evicts all effort slots for this account
      forgetScheduledAnchor(fakeCred);
      await ensureScheduledAnchor(fakeCred, undefined, { thinkingEffort: "high" });
      assert.ok(rpcCalls.length > beforeCount);
    } finally {
      globalThis.fetch = origFetch;
      clearAllScheduledAnchorCaches();
    }
  });

  it("resolves multi-hop CONTENT_FILTER_FALLBACK_MODELS chains and marks truncated Responses tool calls incomplete", async () => {
    const map = parseContentFilterFallbackModels("quick-smart:quick-balanced|quick-fast");
    const tried = new Set<string>(["quick-smart"]);
    const hop1 = resolveContentFilterFallbackModel("quick-smart", map, tried, "quick-smart");
    assert.equal(hop1, "quick-balanced");
    tried.add("quick-balanced");
    const hop2 = resolveContentFilterFallbackModel("quick-balanced", map, tried, "quick-smart");
    assert.equal(hop2, "quick-fast");

    // Mid-stream content_filter while streaming a tool call must NOT emit function_call_arguments.done
    const turn = makeBaseTurn({ stream: true, requestedModel: "quick-balanced" });
    async function* midToolFilterEvents(): AsyncGenerator<GatewayStreamEvent> {
      yield { type: "tool_call_start", index: 0, id: "call_trunc", name: "shell" };
      yield { type: "tool_call_delta", index: 0, id: "call_trunc", argumentsDelta: '{"command":"git' };
      yield { type: "done", stopReason: "content_filter", refusalText: CLEAN_CLIENT_CONTENT_FILTER_MESSAGE };
    }
    const chunks: string[] = [];
    for await (const c of openAiResponsesAdapter.streamSse!(midToolFilterEvents(), turn)) {
      chunks.push(c);
    }
    const joined = chunks.join("");
    assert.equal(joined.includes("response.function_call_arguments.done"), false);
    assert.equal(joined.includes("response.incomplete"), true);
    assert.equal(joined.includes('"status":"incomplete"'), true);
  });

  it("keeps warm/incremental reuse when selection.lane is task but credential cannot use task lane", () => {
    const warmPool = new WarmSessionPool({ warmSessionTtlMs: 60_000, maxWarmSessions: 16 });
    try {
      const scope = "master:ip_abc";
      const convKey = "conv-1";
      const slotId = "slot-web";
      warmPool.park({
        scope,
        conversationKey: convKey,
        slotId,
        isIncognito: false,
        threadId: "thread-warm-1",
        prefixHashes: ["hash-turn-1"],
      });

      const webState = borrowWarmOrEditBranch({
        warmPool,
        turn: makeBaseTurn({
          scope,
          conversationKey: convKey,
          priorPrefixHash: "hash-turn-1",
          incrementalUserText: "follow up",
        }),
        selection: {
          model: "quick-opus55",
          agentMode: "smart",
          thinkingEffort: "medium",
          explicitThinkingEffort: false,
          lane: "task",
        },
        slotId,
        isIncognito: false,
        hasActiveClientTools: false,
        taskLaneUsable: false,
      });
      assert.equal(webState.isWarmIncremental, true);
      assert.equal(webState.threadId, "thread-warm-1");

      // Re-record and confirm OAuth (taskLaneUsable=true) skips warmPool so TaskLaneStrategy handles it
      warmPool.park({
        scope,
        conversationKey: convKey,
        slotId,
        isIncognito: false,
        threadId: "thread-warm-2",
        prefixHashes: ["hash-turn-1"],
      });
      const oauthState = borrowWarmOrEditBranch({
        warmPool,
        turn: makeBaseTurn({
          scope,
          conversationKey: convKey,
          priorPrefixHash: "hash-turn-1",
          incrementalUserText: "follow up",
        }),
        selection: {
          model: "quick-opus55",
          agentMode: "smart",
          thinkingEffort: "medium",
          explicitThinkingEffort: false,
          lane: "task",
        },
        slotId,
        isIncognito: false,
        hasActiveClientTools: false,
        taskLaneUsable: true,
      });
      assert.equal(oauthState.isWarmIncremental, false);
    } finally {
      warmPool.disposeAll();
    }
  });

  it("tolerates legacy v0.1.41 pool-state/settings fields (taskLaneAnchorType, autoDisableAccountExtensions) and handles client-keys purge-expired/batch", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-v0141-srv-"));
    // Seed a legacy v0.1.41 pool-state.json containing removed taskLaneAnchorType/autoDisableAccountExtensions fields -> must load cleanly
    fs.writeFileSync(
      path.join(tmpDir, "pool-state.json"),
      JSON.stringify({
        version: 2,
        updatedAt: new Date().toISOString(),
        seenEnvKeyHashes: [],
        activeKeys: [],
        disabledKeys: [],
        keyLabels: {},
        keyProxies: {},
        accountGroups: [],
        keyGroups: {},
        keyChatAgentIds: {},
        keyChatAgentAutoManaged: {},
        keyAddedAt: {},
        keyAutoDisabled: {},
        lbStrategy: "quota-aware",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 3_600_000,
        autoDisableExhaustedKeys: true,
        incognitoMode: true,
        taskLaneEnabled: false,
        taskLaneStateful: true,
        taskLaneAnchorType: "monitor",
        autoDisableAccountExtensions: true,
        autoEnsureCodingAgent: true,
      }),
    );
    const adminPassword = "v0141-Strong-Admin-Password!";
    const gw = createGatewayServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        gatewayTokens: new Set(["sk-aq-test-token-1234567890abcdef"]),
        adminPassword,
        enableDashboard: true,
        dashboardPath: "/dashboard",
        quickTokens: [],
        disabledQuickTokens: [],
        disabledModels: [],
        keyLabels: {},
        keyProxies: {},
        lbStrategy: "quota-aware",
        sessionAffinityEnabled: true,
        sessionAffinityTtlMs: 3_600_000,
        autoDisableExhaustedKeys: true,
        incognitoMode: true,
        dataDir: tmpDir,
        runIdleTimeoutMs: 600_000,
        runMaxTimeoutMs: 900_000,
        warmSessionTtlMs: 3_600_000,
        maxWarmSessions: 16,
        keyCooldownMs: 30_000,
        clientKeyMaxConcurrent: 0,
        maxBodyBytes: 1_048_576,
      },
    });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", () => resolve()));
    const addr = gw.server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      // Legacy removed settings keys (`taskLaneAnchorType`, `autoDisableAccountExtensions`) are silently ignored -> 200
      const goodSettings = await fetch(`${baseUrl}/v1/admin/settings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
        body: JSON.stringify({ taskLaneAnchorType: "monitor", autoDisableAccountExtensions: false, taskLaneEnabled: true }),
      });
      assert.equal(goodSettings.status, 200);
      const sBody = (await goodSettings.json()) as { settings: Record<string, unknown> };
      assert.equal(sBody.settings.taskLaneEnabled, true);
      assert.equal("taskLaneAnchorType" in sBody.settings, false);
      assert.equal("autoDisableAccountExtensions" in sBody.settings, false);

      // Unauthenticated POST /v1/admin/client-keys/purge-expired -> 401
      const unauthPurge = await fetch(`${baseUrl}/v1/admin/client-keys/purge-expired`, { method: "POST" });
      assert.equal(unauthPurge.status, 401);

      // Create 2 expired keys + 1 active key, then batch-purge expired keys in one call
      const pastIso = new Date(Date.now() - 3_600_000).toISOString();
      const futureIso = new Date(Date.now() + 86_400_000).toISOString();
      for (const item of [
        { name: "exp-1", expiresAt: pastIso },
        { name: "exp-2", expiresAt: pastIso },
        { name: "active-1", expiresAt: futureIso },
      ]) {
        const cr = await fetch(`${baseUrl}/v1/admin/client-keys`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
          body: JSON.stringify(item),
        });
        assert.equal(cr.status, 200);
      }

      const purgeRes = await fetch(`${baseUrl}/v1/admin/client-keys/purge-expired`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(purgeRes.status, 200);
      const purgeBody = (await purgeRes.json()) as {
        ok: boolean;
        purgedCount: number;
        clientKeys: Array<{ name: string; isExpired: boolean }>;
      };
      assert.equal(purgeBody.ok, true);
      assert.equal(purgeBody.purgedCount, 2);
      assert.equal(purgeBody.clientKeys.some((k) => k.name === "active-1"), true);
      assert.equal(purgeBody.clientKeys.some((k) => k.isExpired), false);

      // Batch disable / enable / delete via POST /v1/admin/client-keys/batch
      const unauthBatch = await fetch(`${baseUrl}/v1/admin/client-keys/batch`, { method: "POST" });
      assert.equal(unauthBatch.status, 401);
      const createdBatchIds: string[] = [];
      for (const name of ["batch-a", "batch-b"]) {
        const cr = await fetch(`${baseUrl}/v1/admin/client-keys`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const cb = (await cr.json()) as { key: { id: string } };
        createdBatchIds.push(cb.key.id);
      }
      const disRes = await fetch(`${baseUrl}/v1/admin/client-keys/batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "disable", ids: createdBatchIds }),
      });
      assert.equal(disRes.status, 200);
      const disBody = (await disRes.json()) as { affectedCount: number; clientKeys: Array<{ id: string; enabled: boolean }> };
      assert.equal(disBody.affectedCount, 2);
      assert.equal(disBody.clientKeys.filter((k) => createdBatchIds.includes(k.id)).every((k) => !k.enabled), true);

      const enRes = await fetch(`${baseUrl}/v1/admin/client-keys/batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enable", ids: createdBatchIds }),
      });
      assert.equal(enRes.status, 200);
      const enBody = (await enRes.json()) as { affectedCount: number; clientKeys: Array<{ id: string; enabled: boolean }> };
      assert.equal(enBody.affectedCount, 2);
      assert.equal(enBody.clientKeys.filter((k) => createdBatchIds.includes(k.id)).every((k) => k.enabled), true);

      const delRes = await fetch(`${baseUrl}/v1/admin/client-keys/batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminPassword}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", ids: createdBatchIds }),
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { affectedCount: number; clientKeys: Array<{ id: string }> };
      assert.equal(delBody.affectedCount, 2);
      assert.equal(delBody.clientKeys.some((k) => createdBatchIds.includes(k.id)), false);
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
