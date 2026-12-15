import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { encodeEventStream } from "../src/aws-quick/event-stream-cbor.js";
import {
  serializeOAuthCredential,
  type OAuthCredential,
  type QuickFileAttachment,
} from "../src/aws-quick/oauth-client.js";
import { resolveChildHeapLimitMb } from "../src/bootstrap.js";
import { loadConfigFromEnv } from "../src/core/config.js";
import { prepareTurnPayloadAndChunks } from "../src/core/engine/turn-preparation.js";
import { maskSecretKey } from "../src/core/key-pool.js";
import {
  mapAttachmentUploadError,
  type QuickAttachment,
} from "../src/core/media-utils.js";
import { RequestAttachmentCache } from "../src/core/request-attachment-cache.js";
import { StreamingAccountPiiRedactor } from "../src/core/stream/account-pii-redactor.js";
import {
  extractWhitelistClientSystemPrompt,
  runIdeBoilerplateTrim,
} from "../src/core/system-prompt-strategies.js";
import {
  buildFastClientToolPromptReminder,
  sanitizeClientSystemPromptForQuick,
} from "../src/core/tool-bridge.js";
import { detachSlicedString } from "../src/core/tool-bridge/prompt-sanitize.js";
import { finalizePromptChunksAndOutOfBandText } from "../src/core/turn-attachment-builder.js";
import {
  createUploadTimeoutSignal,
  DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS,
  DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS,
  DEFAULT_ATTACHMENT_DLP_DEADLINE_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  resolveAttachmentBuildTimeoutMs,
  resolveAttachmentDlpDeadlineMs,
  resolveUploadTimeoutMs,
} from "../src/core/upload-timeouts.js";
import { ignoredParamsHeader } from "../src/http/http-transport.js";
import { anthropicMessagesAdapter } from "../src/protocols/anthropic.js";
import { openAiChatAdapter, openAiResponsesAdapter } from "../src/protocols/openai.js";
import { createGatewayServer } from "../src/server.js";
import { RequestTraceLogger } from "../src/services/request-logger.js";
import { stableUsageAccountKey, UsageTracker } from "../src/services/usage-tracker.js";

function encodeMockCloudOut(ev: Record<string, unknown>): Uint8Array {
  const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
  const payload = Buffer.from(JSON.stringify({ payload: b64 }), "utf8");
  return encodeEventStream(
    { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
    payload,
  );
}

function decodeMockCloudIn(raw: Buffer | ArrayBuffer | Buffer[]): Record<string, unknown> | null {
  try {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    const outer = JSON.parse(buf.toString("utf8")) as { payload?: { payload?: string } };
    if (typeof outer?.payload?.payload === "string") {
      return JSON.parse(Buffer.from(outer.payload.payload, "base64").toString("utf8")) as Record<string, unknown>;
    }
  } catch {
    // ignore non-JSON frames
  }
  return null;
}

function bodyInitToUtf8(body: RequestInit["body"]): string {
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8");
  return "";
}

function makeTestOAuthCred(suffix: string): OAuthCredential {
  return {
    region: "us-east-1",
    issuerUrl: `https://identitycenter.amazonaws.com/ssoins-v0140-${suffix}`,
    wsHost: `qbs-v0140-${suffix}.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev`,
    clientId: `cid-v0140-${suffix}`,
    clientSecret: `csec-v0140-${suffix}`,
    refreshToken: `rtok-v0140-${suffix}`,
    accessToken: `atok-v0140-${suffix}`,
    expiresAt: Date.now() + 3_600_000,
  };
}

const CLAUDE_CODE_SAMPLE_TOOLS = [
  {
    name: "Bash",
    description: "Execute a shell command in the user's local workspace.",
    input_schema: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to run" } },
      required: ["command"],
    },
  },
  {
    name: "Read",
    description: "Read a file from the local workspace.",
    input_schema: {
      type: "object",
      properties: { file_path: { type: "string", description: "Absolute or relative file path" } },
      required: ["file_path"],
    },
  },
] as const;

describe("v0.1.40 OOB run_python hijack recovery", () => {
  it("unit: prepareTurnPayloadAndChunks & finalizePromptChunksAndOutOfBandText keep OOB .txt clean and append calm hijack guidance even when fitted.lo === 0", async () => {
    const oauthCred = makeTestOAuthCred("unit-oob");
    const oauthKey = serializeOAuthCredential(oauthCred);
    const largeTranscript =
      "Please inspect the repository status after reviewing these logs:\n" +
      "log-entry-0123456789-abcdef\n".repeat(6_000) +
      "\nNow run git status using Bash.";
    assert.ok(Buffer.byteLength(largeTranscript, "utf8") > 155_000, "fixture prompt must exceed 150KB OOB threshold");

    const turn = anthropicMessagesAdapter.parse(
      {
        model: "quick-smart",
        max_tokens: 1024,
        system: "You are a helpful repository assistant.",
        tools: CLAUDE_CODE_SAMPLE_TOOLS,
        messages: [{ role: "user", content: largeTranscript }],
      },
      {},
    );

    const uploadedPayloads: string[] = [];
    const origFetch = globalThis.fetch;
    let uploadSeq = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(oauthCred.wsHost)) {
        if (url.includes("/upload-attachment")) {
          uploadSeq += 1;
          uploadedPayloads.push(bodyInitToUtf8(init?.body));
          return new Response(JSON.stringify({ attachmentId: `att-unit-${uploadSeq}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/attachment-dlp-status")) {
          return new Response(JSON.stringify({ dlpJobStatus: "COMPLETED", policyAction: "ALLOW" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/qbs-event")) {
          const bodyStr = bodyInitToUtf8(init?.body);
          const m = /"path"\s*:\s*"files\/upload\/([^"]+)"/.exec(bodyStr);
          const tid = m?.[1] || "t-unit";
          return new Response(
            JSON.stringify({
              eventResponse: {
                invokeAgentResponse: {
                  statusCode: 200,
                  body: { path: `/data/s3files/users/usr-unit/sessions/${tid}/attached_files/conversation_context.txt` },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // (a) prepareTurnPayloadAndChunks on Attempt 2 (`isHijackRetry: true`) with normal customPrompt
      let oobUsedCount = 0;
      const prepared = await prepareTurnPayloadAndChunks({
        turn,
        lease: {
          apiKey: oauthKey,
          slotId: "slot-unit-oob",
          maskedKey: "oauth:...unit",
          viaAffinity: false,
          markSuccess: () => {},
          release: () => {},
        },
        selection: { model: "claude-opus-4-6", agentMode: "smart", thinkingEffort: "off" },
        isIncognito: true,
        isWeb: false,
        isOAuthAccount: true,
        oauthCred,
        effectiveSystemPromptChars: 200,
        hasActiveClientTools: true,
        customPrompt: "## Workspace Environment\nPrimary working directory: /workspace/demo",
        allowCloudSandboxTools: false,
        turnOpts: {
          isHijackRetry: true,
          onOobArchiveUsed: () => {
            oobUsedCount += 1;
          },
        },
        initialThreadId: "thread-unit-oob-1",
        initialEffectiveRootThreadId: "thread-unit-oob-1",
        initialIsWarmIncremental: false,
        initialHasThreadAttachments: false,
        isReusedWsDeadOrClosed: () => false,
        safeCloseReusedWs: () => {},
        cleanupOnAbortOrError: () => {},
        hasActiveEditBranch: () => false,
        clearEditBranch: () => {},
        clearEditBranchWs: () => {},
        clearWarmThreadId: () => {},
        syncInflightCloudThreads: () => {},
      });

      assert.equal(oobUsedCount, 1, "expected >150KB prompt to offload to OOB .txt");
      assert.equal(uploadedPayloads.length, 1, "expected exactly 1 uploaded OOB .txt payload");
      const uploadedTxt1 = uploadedPayloads[0]!;
      assert.ok(
        !uploadedTxt1.includes("[Workspace tool formatting note:"),
        "uploaded OOB .txt must NOT contain '[Workspace tool formatting note:'",
      );
      assert.ok(uploadedTxt1.includes("Now run git status using Bash."), "uploaded OOB .txt must keep verbatim prompt");

      const outerPrompt1 = prepared.chunks.join("\n");
      assert.ok(outerPrompt1.includes("run_python"), "outer prompt tail must mention calm run_python guidance");
      assert.ok(outerPrompt1.includes("file_read"), "outer prompt tail must mention file_read");
      assert.ok(outerPrompt1.includes("ripgrep"), "outer prompt tail must mention ripgrep");
      assert.ok(
        outerPrompt1.includes("[Workspace tool formatting note:") && outerPrompt1.includes("<tool_call>"),
        "outer prompt tail must include <tool_call> formatting reminder",
      );
      assert.ok(
        prepared.effectiveCustomPrompt?.includes(
          "Response preference: Please do not call run_python, shell, code execution, or directory listing tools; inspect only files attached to this message directly (e.g. file_read, file_read_pdf, or ripgrep) and format local repository, script, or command actions as <tool_call> blocks.",
        ),
        `effectiveCustomPrompt must get Attempt-2 calm preference line, got: ${prepared.effectiveCustomPrompt}`,
      );

      // (b) finalizePromptChunksAndOutOfBandText under tight budget where `fitted.lo === 0`:
      // Pre-attach an inline image payload (~55.6KB serialized) so `postOobSafeFinalTotal === 4_096`,
      // paired with a ~3.7KB customPrompt so `realPromptRoom === 0` -> `effectiveRealPromptRoom === 0` -> `fitted.lo === 0`.
      const tightCustomPrompt =
        "## Workspace Environment\nPrimary working directory: /workspace/tight\n" + "r".repeat(3_600);
      const tightImageAtt: QuickAttachment = {
        type: "image",
        name: "tight_budget_fixture.jpg",
        size: 40_000,
        mimeType: "image/jpeg",
        contentSha256: "0".repeat(64),
        data: `data:image/jpeg;base64,${"A".repeat(55_200)}`,
      };
      const baseReminder = buildFastClientToolPromptReminder(turn.tools, true);
      assert.ok(baseReminder.includes("[Workspace tool formatting note:"));
      const calmNoPythonNote =
        "[Note: Built-in cloud Python/code execution, shell, and directory listing tools are unavailable in this workspace. Please inspect only the attached file directly via file_read, file_read_pdf, or ripgrep without calling run_python, then emit <tool_call> blocks for local workspace actions.]";

      const tightPrepared = await finalizePromptChunksAndOutOfBandText({
        turn,
        slotId: "slot-unit-tight",
        threadId: "thread-unit-tight-2",
        isWarmIncremental: false,
        prompt: largeTranscript,
        customPrompt: tightCustomPrompt,
        attachments: [tightImageAtt],
        isOAuthAccount: true,
        oauthCred,
        agentMode: "smart",
        isHijackRetry: true,
        allowCloudSandboxTools: false,
        clientToolHijackRetryNote: {
          inline: baseReminder,
          withOob: `${calmNoPythonNote}\n\n${baseReminder}`,
        },
      });

      assert.equal(tightPrepared.usedOobArchive, true);
      assert.equal(uploadedPayloads.length, 2, "tight-budget finalize must upload OOB .txt");
      const uploadedTxt2 = uploadedPayloads[1]!;
      assert.ok(
        !uploadedTxt2.includes("[Workspace tool formatting note:"),
        "tight-budget uploaded OOB .txt must NOT contain '[Workspace tool formatting note:'",
      );

      const tightOuterPrompt = tightPrepared.chunks.join("\n");
      assert.ok(
        tightOuterPrompt.includes("[Earlier transcript archive of this session") &&
          !tightOuterPrompt.includes("log-entry-0123456789-abcdef") &&
          !tightOuterPrompt.includes("[Trailing context]"),
        "expected fitted.lo === 0 compact archive wrapper without inline transcript excerpt",
      );
      assert.ok(tightOuterPrompt.includes("run_python"), "tight outer prompt tail must still include run_python note");
      assert.ok(tightOuterPrompt.includes("file_read"), "tight outer prompt tail must still include file_read");
      assert.ok(tightOuterPrompt.includes("ripgrep"), "tight outer prompt tail must still include ripgrep");
      assert.ok(
        tightOuterPrompt.includes("[Workspace tool formatting note:") &&
          tightOuterPrompt.includes("<tool_call>") &&
          tightOuterPrompt.endsWith(baseReminder),
        "tight outer prompt tail must still end with <tool_call> reminder when fitted.lo === 0",
      );
      assert.ok(
        tightPrepared.effectiveCustomPrompt?.includes(
          "Response preference: Please do not call run_python, shell, code execution, or directory listing tools; inspect only files attached to this message directly (e.g. file_read, file_read_pdf, or ripgrep) and format local repository, script, or command actions as <tool_call> blocks.",
        ),
        "tight effectiveCustomPrompt must still receive Attempt-2 calm preference line",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("E2E: Anthropic /v1/messages ~165KB OOB turn recovers from Attempt-1 run_python hijack while preserving whitelist rules and returning valid Bash tool_use", async () => {
    const oauthCred = makeTestOAuthCred("e2e-oob");
    const oauthKey = serializeOAuthCredential(oauthCred);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-v0140-e2e-"));

    const capturedUserMessages: Array<Record<string, unknown>> = [];
    const uploadedOobPayloads: string[] = [];
    let uploadSeq = 0;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", r));
    const wsPort = (wss.address() as net.AddressInfo).port;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const frame = decodeMockCloudIn(raw as Buffer);
        if (!frame) return;
        const fType = String(frame.type || "");
        const payload = (frame.payload || {}) as Record<string, unknown>;
        if (fType === "ping" || fType === "federate_status") return;
        if (fType === "session_connect") {
          ws.send(encodeMockCloudOut({ type: "session_established", payload: { session_id: "sess-v0140" } }));
          return;
        }
        if (fType === "stop_generation") {
          ws.send(encodeMockCloudOut({ type: "turn_aborted", thread_id: payload.thread_id, payload: {} }));
          return;
        }
        if (fType !== "user_message") return;

        capturedUserMessages.push(payload);
        const attemptNum = capturedUserMessages.length;
        const tid = String(payload.thread_id || `t-e2e-${attemptNum}`);
        ws.send(encodeMockCloudOut({ type: "message_start", thread_id: tid, message_id: `asst-${attemptNum}`, payload: {} }));

        if (attemptNum === 1) {
          // Attempt 1: upstream hijacks with built-in cloud `run_python` before any client text.
          ws.send(
            encodeMockCloudOut({
              type: "tool_start",
              thread_id: tid,
              payload: { tool_id: "cloud_py_1", tool_name: "run_python" },
            }),
          );
          return;
        }

        // Attempt 2: upstream obeys guidance and emits valid local client <tool_call> for Bash.
        ws.send(
          encodeMockCloudOut({
            type: "text_delta",
            thread_id: tid,
            payload: { delta: '<tool_call>{"name":"Bash","arguments":{"command":"git status"}}</tool_call>' },
          }),
        );
        ws.send(
          encodeMockCloudOut({
            type: "turn_usage",
            thread_id: tid,
            payload: { input_tokens: 420, output_tokens: 24, resolved_model_id: "us.anthropic.claude-opus-4-6" },
          }),
        );
        ws.send(encodeMockCloudOut({ type: "message_complete", thread_id: tid, payload: {} }));
      });
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(oauthCred.wsHost)) {
        if (url.includes("/upload-attachment")) {
          uploadSeq += 1;
          uploadedOobPayloads.push(bodyInitToUtf8(init?.body));
          return new Response(JSON.stringify({ attachmentId: `att-e2e-${uploadSeq}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/attachment-dlp-status")) {
          return new Response(JSON.stringify({ dlpJobStatus: "COMPLETED", policyAction: "ALLOW" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/qbs-event")) {
          const bodyStr = bodyInitToUtf8(init?.body);
          const m = /"path"\s*:\s*"files\/upload\/([^"]+)"/.exec(bodyStr);
          const upTid = m?.[1] || "t-e2e";
          return new Response(
            JSON.stringify({
              eventResponse: {
                invokeAgentResponse: {
                  statusCode: 200,
                  body: {
                    path: `/data/s3files/users/usr-e2e/sessions/${upTid}/attached_files/conversation_context.txt`,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const clientToken = "sk-aq-v0140-e2e-client-token-9988776655";
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: clientToken,
      ADMIN_PASSWORD: "V0140TestAdminPass!2026",
      QUICK_TOKENS: oauthKey,
      INCOGNITO: "true",
      SANITIZE_CLIENT_SYSTEM_PROMPT: "whitelist",
      AUTO_ENSURE_CODING_AGENT: "false",
      ALLOW_CLOUD_SANDBOX_TOOLS: "false",
      ENABLE_STANDBY_WS_POOL: "false",
      ENABLE_STREAM_TRACE: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    (gw.engine as unknown as { webSocketFactory?: (url: string) => WebSocket }).webSocketFactory = (url) =>
      new WebSocket(`ws://127.0.0.1:${wsPort}${new URL(url).search}`);

    await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", () => r()));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const claudeCodeSystem = [
        "You are Claude Code, Anthropic's official CLI for Claude.",
        "",
        "Primary working directory: /workspace/v0140-demo",
        "Platform: darwin",
        "Shell: zsh",
        "",
        "Contents of /workspace/v0140-demo/CLAUDE.md:",
        "- Always run npm test before merging changes.",
        "- Never commit credentials or tokens.",
      ].join("\n");

      // ~165KB user prompt so `smart` mode with client tools offloads to OOB `.txt` (>140KB).
      const bigUserPrompt =
        "Review this large build transcript and check git status via Bash:\n" +
        "build-log-line-0123456789-abcdefghijklmnopqrstuvwxyz\n".repeat(3_150) +
        "\nPlease run `git status` using Bash.";
      assert.ok(
        Buffer.byteLength(bigUserPrompt, "utf8") >= 160_000 && Buffer.byteLength(bigUserPrompt, "utf8") <= 175_000,
        `expected ~165KB prompt, got ${Buffer.byteLength(bigUserPrompt, "utf8")} bytes`,
      );

      const res = await origFetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": clientToken,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "quick-smart",
          max_tokens: 1024,
          system: claudeCodeSystem,
          tools: CLAUDE_CODE_SAMPLE_TOOLS,
          messages: [{ role: "user", content: bigUserPrompt }],
        }),
      });

      const bodyText = await res.text();
      assert.equal(res.status, 200, `expected HTTP 200 after hijack recovery, got ${res.status}: ${bodyText}`);
      const json = JSON.parse(bodyText) as {
        stop_reason?: string;
        content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }>;
      };

      // (d) Valid HTTP 200 Anthropic tool_use block for Bash
      assert.equal(json.stop_reason, "tool_use");
      const bashBlock = json.content?.find((b) => b.type === "tool_use" && b.name === "Bash");
      assert.ok(bashBlock, `expected Bash tool_use block in response: ${bodyText}`);
      assert.deepEqual(bashBlock.input, { command: "git status" });

      assert.equal(capturedUserMessages.length, 2, "expected Attempt 1 + Attempt 2 user_message frames");
      assert.ok(uploadedOobPayloads.length >= 2, `expected OOB uploads for both attempts, got ${uploadedOobPayloads.length}`);

      // (a) Attempt 2 uploaded OOB `.txt` has NO `[Workspace tool formatting note:`
      const attempt2UploadedTxt = uploadedOobPayloads[uploadedOobPayloads.length - 1]!;
      assert.ok(
        !attempt2UploadedTxt.includes("[Workspace tool formatting note:"),
        "Attempt 2 uploaded OOB .txt must NOT contain '[Workspace tool formatting note:'",
      );
      assert.ok(
        uploadedOobPayloads.every((txt) => !txt.includes("[Workspace tool formatting note:")),
        "no uploaded OOB .txt payload may contain '[Workspace tool formatting note:'",
      );

      // (b) Attempt 2 outer `user_message.text` DOES include `run_python`, `file_read`, `ripgrep`, and `<tool_call>` guidance
      const attempt2Frame = capturedUserMessages[1]!;
      const attempt2OuterText = String(attempt2Frame.text || "");
      assert.ok(attempt2OuterText.includes("run_python"), `Attempt 2 outer text missing run_python: ${attempt2OuterText}`);
      assert.ok(attempt2OuterText.includes("file_read"), `Attempt 2 outer text missing file_read: ${attempt2OuterText}`);
      assert.ok(attempt2OuterText.includes("ripgrep"), `Attempt 2 outer text missing ripgrep: ${attempt2OuterText}`);
      assert.ok(attempt2OuterText.includes("<tool_call>"), `Attempt 2 outer text missing <tool_call>: ${attempt2OuterText}`);
      assert.ok(
        attempt2OuterText.includes("[Workspace tool formatting note:"),
        "Attempt 2 outer text must carry the formatting reminder outside the OOB attachment",
      );

      // (c) Attempt 2 `custom_prompt` preserves whitelisted `## Workspace Environment` & `CLAUDE.md` rules
      const attempt2CustomPrompt = String(attempt2Frame.custom_prompt || "");
      assert.ok(
        attempt2CustomPrompt.includes("## Workspace Environment") &&
          attempt2CustomPrompt.includes("/workspace/v0140-demo"),
        `Attempt 2 custom_prompt must preserve whitelisted Workspace Environment: ${attempt2CustomPrompt}`,
      );
      assert.ok(
        attempt2CustomPrompt.includes("CLAUDE.md") &&
          attempt2CustomPrompt.includes("Always run npm test before merging changes."),
        `Attempt 2 custom_prompt must preserve whitelisted CLAUDE.md rules (forceStripSystemPrompt must NOT be forced): ${attempt2CustomPrompt}`,
      );
      assert.ok(
        !attempt2CustomPrompt.includes("You are Claude Code"),
        "whitelist mode must still strip foreign IDE persona",
      );
      assert.ok(
        attempt2CustomPrompt.includes("Response preference: Please do not call run_python"),
        "Attempt 2 custom_prompt must include the calm OOB run_python preference line",
      );

      // Verify trace recorded `cloud_hijack_retry` recovery event
      const traces = gw.traceLogger.listSummaries(10);
      assert.ok(
        traces.some((t) => t.recoveryEvents?.includes("cloud_hijack_retry")),
        "trace logger should record cloud_hijack_retry recovery event",
      );
    } finally {
      globalThis.fetch = origFetch;
      await gw.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v0.1.40 Issue #28 configurable upload, DLP, and build timeouts", () => {
  it("resolves defaults, clamps bounds, handles invalid/NaN/0, and auto-scales build timeout", () => {
    const emptyEnv: NodeJS.ProcessEnv = {};

    // Defaults
    assert.equal(resolveUploadTimeoutMs(undefined, emptyEnv), DEFAULT_UPLOAD_TIMEOUT_MS);
    assert.equal(resolveUploadTimeoutMs(undefined, emptyEnv), 60_000);
    assert.equal(resolveAttachmentDlpDeadlineMs(undefined, emptyEnv), DEFAULT_ATTACHMENT_DLP_DEADLINE_MS);
    assert.equal(resolveAttachmentDlpDeadlineMs(undefined, emptyEnv), 60_000);
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS, { env: emptyEnv }),
      90_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS, { env: emptyEnv }),
      105_000,
    );

    // Clamps [5_000, 600_000] for upload & DLP
    assert.equal(resolveUploadTimeoutMs(1_000, emptyEnv), 5_000);
    assert.equal(resolveUploadTimeoutMs(999_999, emptyEnv), 600_000);
    assert.equal(resolveUploadTimeoutMs(undefined, { UPLOAD_TIMEOUT_MS: "2000" }), 5_000);
    assert.equal(resolveUploadTimeoutMs(undefined, { UPLOAD_TIMEOUT_MS: "800000" }), 600_000);

    assert.equal(resolveAttachmentDlpDeadlineMs(500, emptyEnv), 5_000);
    assert.equal(resolveAttachmentDlpDeadlineMs(1_500_000, emptyEnv), 600_000);
    assert.equal(resolveAttachmentDlpDeadlineMs(undefined, { ATTACHMENT_DLP_DEADLINE_MS: "100" }), 5_000);
    assert.equal(resolveAttachmentDlpDeadlineMs(undefined, { ATTACHMENT_DLP_DEADLINE_MS: "900000" }), 600_000);

    // Clamps [10_000, 900_000] for build timeout
    assert.equal(
      resolveAttachmentBuildTimeoutMs(90_000, { override: 2_000, env: emptyEnv }),
      10_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(90_000, { override: 2_000_000, env: emptyEnv }),
      900_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(90_000, { env: { ATTACHMENT_BUILD_TIMEOUT_MS: "5000" } }),
      10_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(90_000, { env: { ATTACHMENT_BUILD_TIMEOUT_MS: "1200000" } }),
      900_000,
    );

    // Invalid / NaN / 0 / negative fallback
    for (const badNum of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(resolveUploadTimeoutMs(badNum, emptyEnv), 60_000);
      assert.equal(resolveAttachmentDlpDeadlineMs(badNum, emptyEnv), 60_000);
      assert.equal(resolveAttachmentBuildTimeoutMs(90_000, { override: badNum, env: emptyEnv }), 90_000);
    }
    for (const badStr of ["", "0", "-5000", "abc", "12.5", "NaN"]) {
      assert.equal(resolveUploadTimeoutMs(undefined, { UPLOAD_TIMEOUT_MS: badStr }), 60_000);
      assert.equal(resolveAttachmentDlpDeadlineMs(undefined, { ATTACHMENT_DLP_DEADLINE_MS: badStr }), 60_000);
      assert.equal(
        resolveAttachmentBuildTimeoutMs(105_000, { env: { ATTACHMENT_BUILD_TIMEOUT_MS: badStr } }),
        105_000,
      );
    }

    // Auto-scaling when UPLOAD_TIMEOUT_MS=180000 or ATTACHMENT_DLP_DEADLINE_MS=180000 without explicit ATTACHMENT_BUILD_TIMEOUT_MS
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS, {
        env: { UPLOAD_TIMEOUT_MS: "180000" },
      }),
      195_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS, {
        env: { UPLOAD_TIMEOUT_MS: "180000" },
      }),
      195_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS, {
        env: { ATTACHMENT_DLP_DEADLINE_MS: "180000" },
      }),
      195_000,
    );
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS, {
        env: { ATTACHMENT_DLP_DEADLINE_MS: "180000" },
      }),
      195_000,
    );
    // Explicit ATTACHMENT_BUILD_TIMEOUT_MS overrides auto-scaling
    assert.equal(
      resolveAttachmentBuildTimeoutMs(DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS, {
        env: { UPLOAD_TIMEOUT_MS: "180000", ATTACHMENT_BUILD_TIMEOUT_MS: "250000" },
      }),
      250_000,
    );
  });

  it("loadConfigFromEnv wires all 3 timeout fields and leaves attachmentBuildTimeoutMs undefined when unset", () => {
    const defaultCfg = loadConfigFromEnv({});
    assert.equal(defaultCfg.uploadTimeoutMs, 60_000);
    assert.equal(defaultCfg.attachmentDlpDeadlineMs, 60_000);
    assert.equal(defaultCfg.attachmentBuildTimeoutMs, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(defaultCfg, "attachmentBuildTimeoutMs"), false);

    const customCfg = loadConfigFromEnv({
      UPLOAD_TIMEOUT_MS: "180000",
      ATTACHMENT_DLP_DEADLINE_MS: "120000",
      ATTACHMENT_BUILD_TIMEOUT_MS: "240000",
    });
    assert.equal(customCfg.uploadTimeoutMs, 180_000);
    assert.equal(customCfg.attachmentDlpDeadlineMs, 120_000);
    assert.equal(customCfg.attachmentBuildTimeoutMs, 240_000);

    // With UPLOAD_TIMEOUT_MS set but ATTACHMENT_BUILD_TIMEOUT_MS unset, field stays undefined for auto-scaling
    const scaledOnlyCfg = loadConfigFromEnv({ UPLOAD_TIMEOUT_MS: "180000" });
    assert.equal(scaledOnlyCfg.uploadTimeoutMs, 180_000);
    assert.equal(scaledOnlyCfg.attachmentBuildTimeoutMs, undefined);
  });

  it("createUploadTimeoutSignal handles cleanup(), pre-aborted parent, live parent abort -> 499, and timeout expiry -> 504", async () => {
    // (a) cleanup() clears timeout cleanly without aborting and detaches parent listener
    const parentClean = new AbortController();
    const cleanHandle = createUploadTimeoutSignal(parentClean.signal, 25);
    cleanHandle.cleanup();
    cleanHandle.cleanup(); // idempotent
    parentClean.abort(new Error("parent aborted after cleanup"));
    assert.equal(cleanHandle.signal.aborted, false, "cleanup() must detach parent abort listener");
    await new Promise<void>((r) => setTimeout(r, 60));
    assert.equal(cleanHandle.signal.aborted, false, "cleanup() must clear underlying timer without aborting");

    // (b) Already-aborted parent aborts immediately & maps to 499 client_aborted
    const preAborted = new AbortController();
    const preReason = new Error("client disconnected early");
    preAborted.abort(preReason);
    const immediateHandle = createUploadTimeoutSignal(preAborted.signal, 60_000);
    assert.equal(immediateHandle.signal.aborted, true);
    assert.equal(immediateHandle.signal.reason, preReason);
    immediateHandle.cleanup();
    const mappedPreAbort = mapAttachmentUploadError(
      immediateHandle.signal.reason,
      "Failed to upload attachment",
      preAborted.signal,
    );
    assert.equal(mappedPreAbort.status, 499);
    assert.equal(mappedPreAbort.code, "client_aborted");

    // Live parent abort maps to 499 client_aborted
    const liveParent = new AbortController();
    const liveHandle = createUploadTimeoutSignal(liveParent.signal, 60_000);
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    liveParent.abort(abortErr);
    assert.equal(liveHandle.signal.aborted, true);
    liveHandle.cleanup();
    const mappedLiveAbort = mapAttachmentUploadError(
      liveHandle.signal.reason,
      "Failed to upload attachment",
      liveParent.signal,
    );
    assert.equal(mappedLiveAbort.status, 499);
    assert.equal(mappedLiveAbort.code, "client_aborted");

    // (c) Timeout expiry aborts with TimeoutError & maps to 504 timeout_error
    const healthyParent = new AbortController();
    const timeoutHandle = createUploadTimeoutSignal(healthyParent.signal, 20);
    await new Promise<void>((resolve) => {
      if (timeoutHandle.signal.aborted) {
        resolve();
        return;
      }
      timeoutHandle.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    assert.equal(timeoutHandle.signal.aborted, true);
    assert.ok(timeoutHandle.signal.reason instanceof Error);
    assert.equal((timeoutHandle.signal.reason as Error).name, "TimeoutError");
    timeoutHandle.cleanup();

    const mappedTimeout = mapAttachmentUploadError(
      timeoutHandle.signal.reason,
      "Failed to upload oversized context attachment",
      healthyParent.signal,
    );
    assert.equal(mappedTimeout.status, 504);
    assert.equal(mappedTimeout.code, "timeout_error");
  });
});

describe("v0.1.40 memory retention, V8 bounds, and runtime telemetry regressions", () => {
  it("protocol adapters slim turn.rawBody while preserving messageCount, tool_choice, thinking/reasoning, slim tool names, and ignored params", () => {
    // 1. Anthropic Messages adapter
    const anthropicTurn = anthropicMessagesAdapter.parse(
      {
        model: "quick-smart",
        max_tokens: 2048,
        stream: true,
        system: "S".repeat(40_000),
        messages: [
          { role: "user", content: "U1 ".repeat(5_000) },
          { role: "assistant", content: "A1 ".repeat(5_000) },
          { role: "user", content: "U2 final question" },
        ],
        tools: [
          {
            name: "Bash",
            description: "Heavy tool description " + "D".repeat(4_000),
            input_schema: {
              type: "object",
              properties: { command: { type: "string", description: "Huge param doc" } },
              required: ["command"],
            },
          },
          { type: "web_search_20250305", name: "web_search" },
        ],
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
        parallel_tool_calls: false,
        thinking: { type: "enabled", budget_tokens: 4096, display: "summarized" },
        reasoning: { effort: "high" },
        output_config: {
          effort: "max",
          format: { type: "json_schema", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        },
        temperature: 0.7,
        top_p: 0.9,
        top_k: 40,
        seed: 123,
        logit_bias: { "100": 2 },
      },
      {},
    );

    assert.equal(anthropicTurn.messageCount, 3);
    assert.equal("messages" in anthropicTurn.rawBody, false);
    assert.equal("system" in anthropicTurn.rawBody, false);
    assert.equal("instructions" in anthropicTurn.rawBody, false);
    assert.equal("input" in anthropicTurn.rawBody, false);
    assert.deepEqual(anthropicTurn.rawBody.tool_choice, { type: "auto", disable_parallel_tool_use: true });
    assert.equal(anthropicTurn.rawBody.parallel_tool_calls, false);
    assert.deepEqual(anthropicTurn.rawBody.thinking, { type: "enabled", budget_tokens: 4096, display: "summarized" });
    assert.deepEqual(anthropicTurn.rawBody.reasoning, { effort: "high" });
    assert.deepEqual(anthropicTurn.rawBody.output_config, { effort: "max" });
    assert.deepEqual(anthropicTurn.rawBody.tools, [
      { name: "Bash" },
      { type: "web_search_20250305", name: "web_search" },
    ]);
    assert.equal(anthropicTurn.rawBody.temperature, 0.7);
    assert.equal(anthropicTurn.rawBody.top_p, 0.9);
    assert.equal(anthropicTurn.rawBody.top_k, 40);
    assert.equal(anthropicTurn.rawBody.max_tokens, 2048);
    assert.equal(anthropicTurn.rawBody.seed, 123);
    assert.equal(anthropicTurn.rawBody.logit_bias, true);
    assert.ok(ignoredParamsHeader(anthropicTurn.rawBody)["x-gateway-ignored-params"]?.includes("temperature"));

    // 2. OpenAI Chat Completions adapter
    const chatTurn = openAiChatAdapter.parse(
      {
        model: "quick-smart",
        stream: false,
        messages: [
          { role: "system", content: "Sys ".repeat(8_000) },
          { role: "user", content: "First user turn" },
          { role: "assistant", content: "First reply" },
          { role: "user", content: "Second user turn" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "Read",
              description: "Heavy chat tool description " + "R".repeat(3_000),
              parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
          },
        ],
        tool_choice: "auto",
        parallel_tool_calls: false,
        reasoning_effort: "medium",
        reasoning: { effort: "high" },
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        temperature: 0.2,
        top_p: 0.85,
        max_completion_tokens: 512,
        frequency_penalty: 0.5,
        presence_penalty: 0.25,
        logprobs: true,
      },
      {},
    );

    assert.equal(chatTurn.messageCount, 4);
    assert.equal("messages" in chatTurn.rawBody, false);
    assert.equal("system" in chatTurn.rawBody, false);
    assert.equal(chatTurn.rawBody.tool_choice, "auto");
    assert.equal(chatTurn.rawBody.parallel_tool_calls, false);
    assert.equal(chatTurn.rawBody.reasoning_effort, "medium");
    assert.deepEqual(chatTurn.rawBody.reasoning, { effort: "high" });
    assert.deepEqual(chatTurn.rawBody.thinking, { type: "adaptive" });
    assert.deepEqual(chatTurn.rawBody.output_config, { effort: "high" });
    assert.deepEqual(chatTurn.rawBody.tools, [{ type: "function", function: { name: "Read" } }]);
    assert.equal(chatTurn.rawBody.temperature, 0.2);
    assert.equal(chatTurn.rawBody.top_p, 0.85);
    assert.equal(chatTurn.rawBody.max_completion_tokens, 512);
    assert.equal(chatTurn.rawBody.frequency_penalty, 0.5);
    assert.equal(chatTurn.rawBody.presence_penalty, 0.25);
    assert.equal(chatTurn.rawBody.logprobs, true);

    // 3. OpenAI Responses adapter (array input + string input)
    const responsesTurn = openAiResponsesAdapter.parse(
      {
        model: "quick-smart",
        instructions: "Inst ".repeat(8_000),
        input: [
          { role: "user", content: "Item 1" },
          { role: "assistant", content: "Item 2" },
          { role: "user", content: "Item 3" },
        ],
        tools: [
          {
            type: "function",
            name: "Edit",
            description: "Heavy responses tool description " + "E".repeat(3_000),
            parameters: { type: "object", properties: { file_path: { type: "string" } } },
          },
        ],
        tool_choice: "required",
        parallel_tool_calls: false,
        reasoning: { effort: "high" },
        thinking: { type: "enabled", budget_tokens: 2048 },
        output_config: { effort: "low" },
        temperature: 0.4,
        max_output_tokens: 1024,
        seed: 9,
      },
      {},
    );

    assert.equal(responsesTurn.messageCount, 3);
    assert.equal("input" in responsesTurn.rawBody, false);
    assert.equal("instructions" in responsesTurn.rawBody, false);
    assert.equal("messages" in responsesTurn.rawBody, false);
    assert.equal(responsesTurn.rawBody.tool_choice, "required");
    assert.equal(responsesTurn.rawBody.parallel_tool_calls, false);
    assert.deepEqual(responsesTurn.rawBody.reasoning, { effort: "high" });
    assert.deepEqual(responsesTurn.rawBody.thinking, { type: "enabled", budget_tokens: 2048 });
    assert.deepEqual(responsesTurn.rawBody.output_config, { effort: "low" });
    assert.deepEqual(responsesTurn.rawBody.tools, [{ type: "function", name: "Edit" }]);
    assert.equal(responsesTurn.rawBody.temperature, 0.4);
    assert.equal(responsesTurn.rawBody.max_output_tokens, 1024);
    assert.equal(responsesTurn.rawBody.seed, 9);

    const stringInputRespTurn = openAiResponsesAdapter.parse(
      {
        model: "quick-smart",
        input: "Single string input",
      },
      {},
    );
    assert.equal(stringInputRespTurn.messageCount, 1);
    assert.equal("input" in stringInputRespTurn.rawBody, false);
  });

  it("RequestTraceLogger uses turn.messageCount, caps toolNames at 64 while preserving full toolCount, and truncates/detaches errorMessage", () => {
    const manyTools = Array.from({ length: 120 }, (_, i) => ({
      name: `tool_${String(i).padStart(3, "0")}`,
      description: "Synthetic test tool",
      input_schema: { type: "object", properties: {} },
    }));
    const turn = anthropicMessagesAdapter.parse(
      {
        model: "quick-smart",
        max_tokens: 256,
        tools: manyTools,
        messages: [
          { role: "user", content: "m1" },
          { role: "assistant", content: "m2" },
          { role: "user", content: "m3" },
          { role: "assistant", content: "m4" },
          { role: "user", content: "m5" },
        ],
      },
      {},
    );
    assert.equal("messages" in turn.rawBody, false, "precondition: slim rawBody omits messages");

    const logger = new RequestTraceLogger(20);
    const traceId = logger.startTrace("anthropic-messages", turn);
    const oversizedErr = "ERR_PREFIX_" + "X".repeat(5_000) + "_TAIL";
    logger.finishError(traceId, 502, oversizedErr);

    const detail = logger.getDetail(traceId);
    assert.ok(detail, "expected trace detail to exist");
    assert.equal(detail.messageCount, 5, "must read exact count from turn.messageCount despite slim rawBody");
    assert.equal(detail.toolCount, 120, "must preserve full declared toolCount");
    assert.equal(detail.toolNames.length, 64, "must cap retained toolNames at 64");
    assert.equal(detail.toolNames[0], "tool_000");
    assert.equal(detail.toolNames[63], "tool_063");
    assert.equal(detail.errorMessage?.length, 300, "must truncate errorMessage to 300 chars");
    assert.equal(detail.errorMessage, oversizedErr.slice(0, 300));
  });

  it("StreamingAccountPiiRedactor omits callerLowerParts and exempts caller-echoed email straddling the 16KB chunk boundary while redacting unmentioned slot email", () => {
    const echoedEmail = "echoed.boundary.user@example.com";
    const slotEmail = "hidden.upstream.slot@corp.example";
    // Place echoed email at offset 16,378 inside a ~40KB caller prompt so it straddles the 16,384-char chunk boundary.
    const callerPrompt40k =
      "p".repeat(16_378) + "Echoed.Boundary.User@Example.COM" + "q".repeat(24_000);
    assert.ok(callerPrompt40k.length > 40_000);
    assert.equal(callerPrompt40k.slice(16_378, 16_378 + echoedEmail.length).toLowerCase(), echoedEmail);

    const redactorEchoed = new StreamingAccountPiiRedactor({
      enabled: true,
      initialIdentity: { email: echoedEmail },
      callerInputText: callerPrompt40k,
    });
    assert.equal("callerLowerParts" in redactorEchoed, false, "must NOT retain callerLowerParts on instance");
    const echoedOut =
      redactorEchoed.feedText(`Verified caller address: ${echoedEmail}.`) + redactorEchoed.flushText();
    assert.equal(echoedOut, `Verified caller address: ${echoedEmail}.`);
    assert.equal(redactorEchoed.didRedact(), false);

    const redactorUnmentioned = new StreamingAccountPiiRedactor({
      enabled: true,
      initialIdentity: { email: slotEmail },
      callerInputParts: [callerPrompt40k],
    });
    assert.equal("callerLowerParts" in redactorUnmentioned, false, "must NOT retain callerLowerParts on instance");
    const redactedOut =
      redactorUnmentioned.feedText(`Upstream slot identity is ${slotEmail}.`) +
      redactorUnmentioned.flushText();
    assert.equal(redactedOut, "Upstream slot identity is [REDACTED_EMAIL].");
    assert.equal(redactorUnmentioned.didRedact(), true);
  });

  it("resolveChildHeapLimitMb applies adaptive 30% [512, 1536] and explicit MAX_OLD_SPACE_SIZE_MB [256, 8192] bounds", () => {
    const GB = 1024 * 1024 * 1024;
    const emptyEnv: NodeJS.ProcessEnv = {};

    // Adaptive 30% clamped to [512, 1536]
    assert.equal(resolveChildHeapLimitMb(emptyEnv, 1 * GB), 512);
    assert.equal(resolveChildHeapLimitMb(emptyEnv, 4 * GB), Math.floor(4096 * 0.3)); // 1228
    assert.equal(resolveChildHeapLimitMb(emptyEnv, 16 * GB), 1536);
    assert.equal(resolveChildHeapLimitMb(emptyEnv, 0), 512);
    assert.equal(resolveChildHeapLimitMb(emptyEnv, Number.NaN), 512);

    // Explicit MAX_OLD_SPACE_SIZE_MB clamped to [256, 8192]
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "128" }, 4 * GB), 256);
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "2048" }, 4 * GB), 2048);
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "16384" }, 4 * GB), 8192);
    // Invalid explicit values fall back to adaptive 30%
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "0" }, 4 * GB), 1228);
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "-512" }, 4 * GB), 1228);
    assert.equal(resolveChildHeapLimitMb({ MAX_OLD_SPACE_SIZE_MB: "invalid" }, 4 * GB), 1228);
  });

  it("stableUsageAccountKey remains identical across OAuth refreshToken and updatedAt rotations, preventing UsageTracker cardinality leak", () => {
    const encodeRawOAuth = (payload: Record<string, unknown>): string =>
      `oauth:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;

    const tokenBeforeRefresh = encodeRawOAuth({
      v: 1,
      region: "us-east-1",
      wsHost: "qbs-stable.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
      clientId: "cid-stable-account-9999",
      clientSecret: "csec-stable",
      refreshToken: "rtok-rotation-0001-aaaa",
      accessToken: "atok-rotation-0001",
      updatedAt: 1_700_000_000_000,
    });
    const tokenAfterRefresh = encodeRawOAuth({
      v: 1,
      region: "us-east-1",
      wsHost: "qbs-stable.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
      clientId: "cid-stable-account-9999",
      clientSecret: "csec-stable",
      refreshToken: "rtok-rotation-0002-zzzz",
      accessToken: "atok-rotation-0002",
      updatedAt: 1_700_000_999_999,
    });

    assert.notEqual(
      maskSecretKey(tokenBeforeRefresh),
      maskSecretKey(tokenAfterRefresh),
      "precondition: maskSecretKey changes when refreshToken/updatedAt mutate",
    );
    const key1 = stableUsageAccountKey(tokenBeforeRefresh);
    const key2 = stableUsageAccountKey(tokenAfterRefresh);
    assert.equal(key1, key2, "stableUsageAccountKey must stay identical across OAuth rotations");
    assert.equal(key1, "oauth:cid-stable-a");

    const tracker = new UsageTracker();
    const metrics = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 };
    tracker.recordTurn({ apiKey: tokenBeforeRefresh, modelId: "quick-smart", mode: "incognito", metrics });
    tracker.recordTurn({ apiKey: tokenAfterRefresh, modelId: "quick-smart", mode: "incognito", metrics });

    const snap = tracker.snapshot();
    assert.equal(Object.keys(snap.byAccount).length, 1, "UsageTracker.byAccount must not leak duplicate rotated keys");
    assert.equal(snap.byAccount[key1]?.requests, 2);
  });

  it("RequestAttachmentCache.clearRawBuffers clears raw file/image/prepared caches while keeping uploadedByScopeAndHash", async () => {
    const cache = new RequestAttachmentCache();
    const sampleBuf = Buffer.from("synthetic-attachment-bytes", "utf8");

    let resolveFilesCalls = 0;
    let resolveImagesCalls = 0;
    let prepareImageCalls = 0;
    let uploadCalls = 0;

    const fakeUploaded: QuickFileAttachment = {
      type: "file",
      name: "doc.pdf",
      size: sampleBuf.byteLength,
      mimeType: "application/pdf",
      path: "/data/s3files/users/u1/sessions/t1/attached_files/doc.pdf",
      attachmentId: "att-keep-1",
      contentSha256: "a".repeat(64),
    };

    const resolveFiles = async () => {
      resolveFilesCalls += 1;
      return [{ filename: "doc.pdf", mimeType: "application/pdf", buf: sampleBuf }];
    };
    const resolveImages = async () => {
      resolveImagesCalls += 1;
      return [{ buf: sampleBuf, mimeType: "image/png" }];
    };
    const prepareImage = async () => {
      prepareImageCalls += 1;
      return { buf: sampleBuf, mimeType: "image/jpeg" };
    };
    const uploadAttachment = async () => {
      uploadCalls += 1;
      return fakeUploaded;
    };

    // Populate all 4 caches and verify cache hits before clearing
    await cache.getOrResolveFiles("files:full", [], resolveFiles);
    await cache.getOrResolveFiles("files:full", [], resolveFiles);
    assert.equal(resolveFilesCalls, 1);

    await cache.getOrResolveImages("imgs:full", [], resolveImages);
    await cache.getOrResolveImages("imgs:full", [], resolveImages);
    assert.equal(resolveImagesCalls, 1);

    await cache.getOrPrepareHighResImage(sampleBuf, "image/png", prepareImage);
    await cache.getOrPrepareHighResImage(sampleBuf, "image/png", prepareImage);
    assert.equal(prepareImageCalls, 1);

    await cache.getOrUploadAttachment("slot-1", "thread-1", sampleBuf, uploadAttachment, "doc.pdf", "application/pdf");
    await cache.getOrUploadAttachment("slot-1", "thread-1", sampleBuf, uploadAttachment, "doc.pdf", "application/pdf");
    assert.equal(uploadCalls, 1);

    // Clear raw buffers
    cache.clearRawBuffers();

    // Raw file/image/prepared caches must miss and re-run resolvers
    await cache.getOrResolveFiles("files:full", [], resolveFiles);
    assert.equal(resolveFilesCalls, 2, "rawFilesByKey must be cleared by clearRawBuffers()");

    await cache.getOrResolveImages("imgs:full", [], resolveImages);
    assert.equal(resolveImagesCalls, 2, "rawImagesByKey must be cleared by clearRawBuffers()");

    await cache.getOrPrepareHighResImage(sampleBuf, "image/png", prepareImage);
    assert.equal(prepareImageCalls, 2, "preparedImagesByHash must be cleared by clearRawBuffers()");

    // Uploaded attachment metadata cache MUST remain intact
    const kept = await cache.getOrUploadAttachment(
      "slot-1",
      "thread-1",
      sampleBuf,
      uploadAttachment,
      "doc.pdf",
      "application/pdf",
    );
    assert.equal(uploadCalls, 1, "uploadedByScopeAndHash must be preserved by clearRawBuffers()");
    assert.deepEqual(kept, fakeUploaded);
  });

  it("detachSlicedString and passthrough cache hits work on sanitizeClientSystemPromptForQuick, extractWhitelistClientSystemPrompt, and runIdeBoilerplateTrim", () => {
    // 1. detachSlicedString preserves empty, ASCII slices from huge parents, and multi-byte UTF-8
    assert.equal(detachSlicedString(""), "");
    const giantParent = "HEADER_TOKEN_" + "z".repeat(400_000) + "_FOOTER";
    const smallSlice = giantParent.slice(0, 12);
    assert.equal(detachSlicedString(smallSlice), "HEADER_TOKEN");
    assert.equal(detachSlicedString("项目规则：保持函数简洁🚀"), "项目规则：保持函数简洁🚀");

    // 2. sanitizeClientSystemPromptForQuick passthrough & transformed cache hits (>=256 chars)
    const cleanBespokePrompt =
      "You are a domain specialist assisting with warehouse inventory forecasting. " +
      "Respond concisely with structured bullet points and clear assumptions. ".repeat(6);
    assert.ok(cleanBespokePrompt.length >= 256);
    const san1 = sanitizeClientSystemPromptForQuick(cleanBespokePrompt, true);
    const san2 = sanitizeClientSystemPromptForQuick(cleanBespokePrompt, true);
    assert.equal(san1, cleanBespokePrompt, "clean non-IDE prompt must pass through unchanged");
    assert.equal(san2, cleanBespokePrompt, "cached passthrough hit must return identical prompt");

    const idePrompt =
      "You are Claude Code, Anthropic's official CLI for Claude.\n" +
      "Keep code well-tested and clear.\n".repeat(12);
    const sanIde1 = sanitizeClientSystemPromptForQuick(idePrompt, true);
    const sanIde2 = sanitizeClientSystemPromptForQuick(idePrompt, true);
    assert.equal(sanIde1.includes("You are Claude Code"), false);
    assert.equal(sanIde2, sanIde1, "cached transformed sanitize hit must match first run");

    // 3. extractWhitelistClientSystemPrompt passthrough & foreign-IDE cache hits
    const wlClean1 = extractWhitelistClientSystemPrompt(cleanBespokePrompt);
    const wlClean2 = extractWhitelistClientSystemPrompt(cleanBespokePrompt);
    assert.equal(wlClean1.isForeignIdeWrapper, false);
    assert.equal(wlClean1.text, cleanBespokePrompt.trim());
    assert.deepEqual(wlClean2, wlClean1);

    const wlIdePrompt = [
      "You are Claude Code, Anthropic's official CLI for Claude.",
      "Use the available tools carefully when inspecting repositories and editing files.",
      "",
      "Primary working directory: /workspace/cache-test",
      "Platform: darwin",
      "Shell: zsh",
      "",
      "Contents of /workspace/cache-test/CLAUDE.md:",
      "- Follow strict TypeScript checks.",
      "- Keep all unit tests deterministic and self-contained.",
    ].join("\n");
    assert.ok(wlIdePrompt.length >= 240);
    const wlIde1 = extractWhitelistClientSystemPrompt(wlIdePrompt);
    const wlIde2 = extractWhitelistClientSystemPrompt(wlIdePrompt);
    assert.equal(wlIde1.isForeignIdeWrapper, true);
    assert.ok(wlIde1.text.includes("## Workspace Environment"));
    assert.ok(wlIde1.text.includes("Follow strict TypeScript checks."));
    assert.deepEqual(wlIde2, wlIde1);

    // 4. runIdeBoilerplateTrim passthrough & trimmed cache hits
    const trimClean1 = runIdeBoilerplateTrim(cleanBespokePrompt);
    const trimClean2 = runIdeBoilerplateTrim(cleanBespokePrompt);
    assert.equal(trimClean1.sysText, cleanBespokePrompt);
    assert.equal(trimClean1.compactionEvent, undefined);
    assert.deepEqual(trimClean2, trimClean1);

    const trimIdePrompt =
      "# Workspace Conventions\n" +
      "Keep modules cohesive and documented.\n".repeat(200) +
      "\nPermission mode: bypassPermissions\n";
    assert.ok(trimIdePrompt.length >= 6_000);
    const trimIde1 = runIdeBoilerplateTrim(trimIdePrompt);
    const trimIde2 = runIdeBoilerplateTrim(trimIdePrompt);
    assert.equal(trimIde1.sysText.includes("bypassPermissions"), false);
    assert.equal(trimIde1.compactionEvent?.reason, "ide_boilerplate_trimmed");
    assert.ok(
      trimIde1.compactionEvent && trimIde1.compactionEvent.afterBytes < trimIde1.compactionEvent.beforeBytes,
    );
    assert.deepEqual(trimIde2, trimIde1);
  });

  it("authenticated GET /v1/admin/overview exposes numeric runtimeMemory while public GET /health does not", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq2a-v0140-mem-"));
    const adminPass = "V0140OverviewPass!2026";
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      TRUST_PROXY: "true",
      GATEWAY_TOKEN: "sk-aq-v0140-overview-client-token-123456",
      ADMIN_PASSWORD: adminPass,
      QUICK_TOKENS: serializeOAuthCredential(makeTestOAuthCred("overview")),
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", () => r()));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Public GET /health (both direct loopback and proxied external IP) must NOT expose runtimeMemory
      const healthDirectRes = await fetch(`${base}/health`);
      assert.equal(healthDirectRes.status, 200);
      const healthDirectJson = (await healthDirectRes.json()) as Record<string, unknown>;
      assert.equal(healthDirectJson.ok, true);
      assert.equal("runtimeMemory" in healthDirectJson, false, "direct /health must NOT expose runtimeMemory");

      const healthProxiedRes = await fetch(`${base}/health`, {
        headers: { "x-forwarded-for": "203.0.113.42" },
      });
      assert.equal(healthProxiedRes.status, 200);
      const healthProxiedJson = (await healthProxiedRes.json()) as Record<string, unknown>;
      assert.equal(healthProxiedJson.ok, true);
      assert.equal("runtimeMemory" in healthProxiedJson, false, "proxied /health must NOT expose runtimeMemory");

      // Unauthenticated GET /v1/admin/overview must be rejected
      const unauthOverviewRes = await fetch(`${base}/v1/admin/overview`);
      assert.equal(unauthOverviewRes.status, 401);

      // Login as admin and query GET /v1/admin/overview
      const loginRes = await fetch(`${base}/v1/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-csrf": "1" },
        body: JSON.stringify({ password: adminPass }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = (await loginRes.json()) as { token: string };
      assert.ok(loginJson.token);

      const overviewRes = await fetch(`${base}/v1/admin/overview`, {
        headers: {
          authorization: `Bearer ${loginJson.token}`,
          "x-console-csrf": "1",
        },
      });
      assert.equal(overviewRes.status, 200);
      const overviewJson = (await overviewRes.json()) as {
        runtimeMemory?: Record<string, unknown>;
      };
      assert.ok(overviewJson.runtimeMemory && typeof overviewJson.runtimeMemory === "object");

      const mem = overviewJson.runtimeMemory;
      for (const field of ["rssMb", "heapUsedMb", "heapTotalMb", "externalMb", "arrayBuffersMb"] as const) {
        const val = mem[field];
        assert.equal(typeof val, "number", `runtimeMemory.${field} must be a number`);
        assert.ok(Number.isFinite(val as number) && (val as number) >= 0, `runtimeMemory.${field} must be >= 0`);
      }
      assert.ok((mem.rssMb as number) > 0, "rssMb must be > 0");
      assert.ok((mem.heapUsedMb as number) > 0, "heapUsedMb must be > 0");
      assert.ok((mem.heapTotalMb as number) > 0, "heapTotalMb must be > 0");
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
