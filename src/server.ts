
import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import type { ParsedProtocolTurn } from "./core/types.js";
import { RequestAdmission, explicitSessionKey } from "./core/request-admission.js";
import { resolveModelRoute } from "./services/model-router.js";

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKModel } from "./aws-quick/types.js";
import { closeAllOAuthServers, isAccountSuspendedError, isPermanentOAuthRevocationError } from "./aws-quick/oauth-client.js";
import {
  assertDataDirWritable,
  findInsecurePlaceholderConfig,
  isDockerDataDirMounted,
  isPlaceholderSecret,
  loadConfigFromEnv,
  loadDotEnv,
} from "./core/config.js";
import { QuickExecutionEngine, mapSdkError } from "./core/engine.js";
import { UpstreamKeyPool } from "./core/key-pool.js";
import {
  GatewayError,
  clientVisibleModelId,
  publicModelId,
  publicModelLabel,
  sanitizeClientThinkingText,
  type GatewayConfig,
  type GatewayStreamEvent,
} from "./core/types.js";
import {
  anthropicModelEntry,
  extractClientCredential,
  ignoredParamsHeader,
  isAdminSurfaceRoute,
  isAnthropicCaller,
  normalizeRoutePath,
  splitNoCacheRoutePrefix,
  pipeSseStream,
  readJsonBody,
  SECURITY_HEADERS,
  sendHtml,
  sendJson,
  SSE_EARLY_FLUSH_BYTES,
} from "./http/http-transport.js";
import {
  tapStreamWithLedger as tapStreamWithLedgerCore,
  tapStreamWithTrace as tapStreamWithTraceCore,
  type LedgerTapInfo,
} from "./http/stream-telemetry.js";
import {
  anthropicMessagesAdapter,
  estimateAnthropicTokens,
  formatAnthropicError
} from "./protocols/anthropic.js";
import { NO_CACHE_HEADER } from "./protocols/common.js";
import type { ProtocolAdapter } from "./protocols/common.js";
import {
  formatOpenAiError,
  openAiChatAdapter,
  openAiResponsesAdapter
} from "./protocols/openai.js";

import { ClientGatewayKeyManager, type AuthenticatedClientIdentity } from "./services/client-keys.js";
import { ModelAccessController } from "./services/model-access.js";
import {
  filterTaskLaneModels,
  formatOpenAiModelList,
  listLiveModels,
  resolveEffectiveCapabilityModelId,
  resolveKnownModelId,
  resolveModelSelection,
  TASK_LANE_MODEL_IDS,
  type ResolvedModelSelection,
} from "./services/model-catalog.js";
import { fetchAllAccountQuotas } from "./services/quota-service.js";
import { fetchAccountUsageQuota } from "./services/quota-service.js";
import { LimitQuotaProbe } from "./services/limit-quota-probe.js";

import { RequestTraceLogger, type RequestProtocolTag } from "./services/request-logger.js";
import { EXIT_CODE_SELF_UPDATE_RESTART } from "./services/self-updater.js";
import { readPackageVersion } from "./services/update-checker.js";
import { getActiveModelMappingStore } from "./services/model-mapping-store.js";
import { UsageLedger } from "./services/usage-ledger.js";
import { UsageTracker } from "./services/usage-tracker.js";
import { redactSecrets } from "./utils/hash.js";
import { sanitizeUserAgent } from "./utils/user-agent.js";
import { AdminAuthManager, AuthFailureThrottle, clientIpOf, isDirectLoopbackRequest } from "./web/admin-auth.js";
import { localizeAdminError, resolveAdminLang } from "./web/admin-i18n.js";
import { tryHandleWebAdminRoute } from "./web/admin-routes.js";

/**
 * Request-level no-cache isolation.
 *
 * A turn flagged by `x-no-cache: 1` or the `[nocache]` model suffix must never read or write
 * any reusable state: clearing `conversationKey` skips sticky session-affinity lookup/bind,
 * clearing `incrementalUserText` blocks `warmPool.lookup()`, and clearing
 * `currentInputPrefixHash` blocks `warmPool.park()` in the stream finalizer (which gates on it).
 * Task-lane reuse is separately bypassed via `ParsedProtocolTurn.noCache` in `TaskLaneStrategy`.
 */
export function applyNoCacheRequestIsolation(turn: ParsedProtocolTurn): void {
  if (!turn.noCache) return;
  turn.conversationKey = undefined;
  turn.incrementalUserText = undefined;
  turn.currentInputPrefixHash = undefined;
}

export interface GatewayServerOptions {
  config: GatewayConfig;
  modelListFetcher?: (apiKey: string) => Promise<SDKModel[]>;
  turnExecutor?: (turn: ParsedProtocolTurn, pool: UpstreamKeyPool) => AsyncGenerator<GatewayStreamEvent, void, unknown>;
  quotaHttpFetcher?: typeof fetch;
  sessionRpcFetcher?: typeof fetch;
  meFetcher?: NonNullable<Parameters<typeof fetchAllAccountQuotas>[1]>["meFetcher"];

  /** Optional override for the 10s delayed post-dispatch SSE keepalive threshold (primarily for deterministic tests). */
  flushEarlyDelayMs?: number;
  /** Optional override for the 25s post-lease max-wait SSE keepalive floor preventing 30s client/proxy 499s. */
  flushEarlyMaxTotalWaitMs?: number;
  /** Optional callback triggered after a verified Web Console self-update/rollback requests process restart. */
  requestSelfUpdateRestart?: () => void;
  /** Optional custom fetch used by Web Console self-update downloads (primarily for tests). */
  selfUpdateFetcher?: typeof fetch;
  /** Optional override fetcher for the bounded limit-triggered quota probe (feature branch). */
  limitQuotaFetcher?: typeof fetchAccountUsageQuota;

}

export interface GatewayServerInstance {
  server: http.Server;
  engine: QuickExecutionEngine;
  keyPool: UpstreamKeyPool;
  clientKeys: ClientGatewayKeyManager;
  modelAccess: ModelAccessController;
  usageTracker: UsageTracker;
  usageLedger: UsageLedger;
  traceLogger: RequestTraceLogger;
  admission: RequestAdmission;
  close: () => Promise<void>;
}

const PROTOCOL_ROUTES: Record<string, { adapter: ProtocolAdapter; tag: RequestProtocolTag }> = {
  "/v1/chat/completions": { adapter: openAiChatAdapter, tag: "openai-chat" },
  "/chat/completions": { adapter: openAiChatAdapter, tag: "openai-chat" },
  "/v1/responses": { adapter: openAiResponsesAdapter, tag: "openai-responses" },
  "/responses": { adapter: openAiResponsesAdapter, tag: "openai-responses" },
  "/v1/messages": { adapter: anthropicMessagesAdapter, tag: "anthropic-messages" },
  "/messages": { adapter: anthropicMessagesAdapter, tag: "anthropic-messages" }
};

/**
 * Client-facing routing diagnostics. Header names and values are gateway-branded only: they
 * never carry an upstream model id, host, region, slot id or account identity.
 */
const CLIENT_HEADER_MODE = "x-gateway-mode";
const CLIENT_HEADER_EFFORT = "x-gateway-effort";
const CLIENT_HEADER_ROUTED_MODEL = "x-gateway-routed-model";
const CLIENT_HEADER_AGENT_MODE = "x-gateway-agent-mode";
const CLIENT_HEADER_THINKING_EFFORT = "x-gateway-thinking-effort";
const CLIENT_HEADER_THINKING_VISIBLE = "x-gateway-thinking-visible";
const CLIENT_HEADER_NORMALIZED = "x-gateway-normalized";
const CLIENT_CORS_EXPOSE_HEADERS =
  `x-gateway-ignored-params, retry-after, ${CLIENT_HEADER_MODE}, ${CLIENT_HEADER_EFFORT}, ${CLIENT_HEADER_ROUTED_MODEL}`;

/** Drops gateway-injected upstream routing diagnostics from thinking deltas before they reach a client. */
async function* sanitizeClientStreamEvents(
  events: AsyncGenerator<GatewayStreamEvent, void, unknown>,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  for await (const ev of events) {
    if (ev.type === "thinking") {
      const text = sanitizeClientThinkingText(ev.text);
      if (!text && ev.lateRoutingCorrection) continue;
      if (!ev.actualRoutedModel && text === ev.text) {
        yield ev;
      } else {
        const { actualRoutedModel: _actualRoutedModel, ...rest } = ev;
        yield { ...rest, text };
      }
      continue;
    }
    yield ev;
  }
}

/** Projects one formatted `/v1/models` entry into the public `claude-*` space, or drops it. */
function toPublicModelEntry(
  entry: ReturnType<typeof formatOpenAiModelList>[number],
): ReturnType<typeof formatOpenAiModelList>[number] | null {
  const id = publicModelId(entry.id);
  if (!id) return null;
  const name = publicModelLabel(entry.name);
  return {
    id,
    object: "model",
    created: entry.created,
    owned_by: "anthropic",
    ...(name ? { name } : {}),
    context_length: entry.context_length,
    max_input_tokens: entry.max_input_tokens,
  };
}

export function createGatewayServer(options: GatewayServerOptions): GatewayServerInstance {
  const { config } = options;
  const adminAuth = new AdminAuthManager(config);
  const keyPool = new UpstreamKeyPool(config);
  const getRuntimeTaskLaneEnabled = () => keyPool.getSettings().taskLaneEnabled;
  const clientKeys = new ClientGatewayKeyManager(config, { getTaskLaneEnabled: getRuntimeTaskLaneEnabled });
  const protocolAuthThrottle = new AuthFailureThrottle();
  const protocolHighEntropyFailureThrottle = new AuthFailureThrottle(30, 15 * 60_000);
  // Ephemeral per-process HMAC secret used to partition WarmSessionPool / TaskLane / SessionAffinity
  // scopes across distinct client IPs sharing a public API key without persisting raw IPs in memory keys.
  const scopeIpHmacKey = crypto.randomBytes(32);
  const clientIpScopeTagOf = (ip: string): string =>
    crypto.createHmac("sha256", scopeIpHmacKey).update(ip || "unknown").digest("hex").slice(0, 12);
  const isHighEntropyClientToken = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (trimmed.length < 24) return false;
    return new Set(trimmed).size >= 10;
  };
  const authenticateProtocolClient = (req: http.IncomingMessage, opts: { checkQuotaCap?: boolean } = {}) => {
    const ip = clientIpOf(req, config.trustProxy);
    const cred = extractClientCredential(req);
    const ipLockedOut = protocolAuthThrottle.isLockedOut(ip);
    if (ipLockedOut) {
      // Prevent collateral NAT/shared-IP DoS against legitimate holders of high-entropy (>=24 char,
      // >=10 unique chars, e.g. 128-bit `sk-aq-...`) keys while strictly blocking short/weak brute-force
      // attempts and disabled/expired/quota-exceeded key enumeration — and NEVER clearing the IP lockout.
      // A bounded secondary failure budget caps high-entropy probing from a locked IP to 30 misses / 15m.
      if (!isHighEntropyClientToken(cred)) {
        protocolAuthThrottle.assertAllowed(ip);
      }
      protocolHighEntropyFailureThrottle.assertAllowed(ip);
      try {
        return clientKeys.authenticateClient(cred, opts);
      } catch {
        protocolHighEntropyFailureThrottle.recordFailure(ip);
        protocolAuthThrottle.assertAllowed(ip);
        throw new GatewayError("Too many failed authentication attempts. Please retry later.", 429, "rate_limit_exceeded");
      }
    }
    try {
      // Never clear `protocolAuthThrottle` on a valid key hit so a holder of one valid sub-key
      // cannot reset their IP's failed-auth counter every 7 guesses to brute-force sibling keys.
      return clientKeys.authenticateClient(cred, opts);
    } catch (err) {
      const gwErr = mapSdkError(err);
      if (gwErr.status === 401) {
        protocolAuthThrottle.recordFailure(ip);
      }
      throw err;
    }
  };
  const modelAccess = new ModelAccessController(config, { getTaskLaneEnabled: getRuntimeTaskLaneEnabled });
  const usageTracker = new UsageTracker();
  const usageLedger = new UsageLedger(config.usageLedgerFile, config.recordClientIp !== false);
  // One-shot, asynchronous pricing of ledger rows written before prices were recorded. It never
  // blocks request handling, runs in bounded batches, and disables itself from v0.1.45 onward.
  try {
    const costBackfill = usageLedger.startCostBackfill({
      version: readPackageVersion(),
      onProgress: (status) => {
        if (status.processed > 0) console.log(JSON.stringify({ event: "ledger_cost_backfill", ...status }));
      }
    });
    if (costBackfill.phase !== "idle") {
      console.log(
        JSON.stringify({
          event: "ledger_cost_backfill_scheduled",
          phase: costBackfill.phase,
          pending: costBackfill.pending,
          processed: costBackfill.processed
        })
      );
    }
  } catch {
    // Maintenance only; never let it break startup.
  }

  const traceFilePath = config.dataDir ? path.join(config.dataDir, "request-traces.json") : undefined;
  const traceLogger = new RequestTraceLogger(100, traceFilePath, config.recordClientIp !== false);
  const limitQuotaProbe = new LimitQuotaProbe(keyPool, { fetcher: options.limitQuotaFetcher });
  const engine = new QuickExecutionEngine({
    config,
    usageTracker,
    modelListFetcher: options.modelListFetcher,
    onAccountLimit: (apiKey) => {
      void limitQuotaProbe.trigger(apiKey);
    },
    limitQuotaStats: () => limitQuotaProbe.snapshot(),
  });
  engine.seedObservedModels(
    traceLogger
      .listSummaries(100)
      .reverse()
      .filter((r) => typeof r.metrics?.resolvedModel === "string" && r.metrics.resolvedModel.trim().length > 0)
      .map((r) => {
        let agentMode = r.agentMode;
        if (!agentMode && r.requestedModel && resolveKnownModelId(r.requestedModel)) {
          try {
            agentMode = resolveModelSelection(r.requestedModel, {}).selection.agentMode;
          } catch {
            agentMode = undefined;
          }
        }
        return {
          slotId: r.slotId,
          agentMode,
          resolvedModel: r.metrics?.resolvedModel,
        };
      }),
  );
  keyPool.setOnSlotInvalidated((slotId, opts) => {
    engine.invalidateWarmSessionsForSlot(slotId, opts);
  });
  keyPool.setOnSlotRekeyed((oldSlotId, newSlotId, newRawKey) => {
    engine.rekeyWarmSessionsForSlot(oldSlotId, newSlotId, newRawKey);
  });
  keyPool.setStandbyProbe((slotId) => engine.hasOpenStandbyForSlot(slotId, keyPool.getSettings().incognitoMode));


  /** Reject unknown base model ids with 404 before any account-pool / spend-guard logic runs. Does not touch pool scheduling state. */
  async function assertModelExists(requestedModel: string, accountGroup?: string | null): Promise<void> {
    const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
    const canonical = resolveKnownModelId(requestedModel, { taskLaneEnabled });
    if (!canonical) {
      throw new GatewayError(`Model '${requestedModel}' not found.`, 404, "model_not_found", "model");
    }
    if (
      !taskLaneEnabled &&
      (TASK_LANE_MODEL_IDS as readonly string[]).includes(canonical)
    ) {
      throw new GatewayError(
        `Model '${requestedModel}' is not enabled on this gateway.`,
        404,
        "model_not_found",
        "model",
      );
    }
    if (!options.modelListFetcher) return;
    const probeKey =
      keyPool.enabledKeyCount(accountGroup) > 0
        ? keyPool.peekKeyForCatalog(accountGroup)
        : undefined;
    if (!probeKey) return;
    let catalog: Awaited<ReturnType<typeof listLiveModels>>;
    try {
      catalog = await listLiveModels(probeKey, options.modelListFetcher, { taskLaneEnabled: keyPool.getSettings().taskLaneEnabled });
    } catch {
      return;
    }
    if (!catalog.some((m) => m.id.toLowerCase() === canonical.toLowerCase())) {
      throw new GatewayError(`Model '${requestedModel}' not found.`, 404, "model_not_found", "model");
    }
  }


  function isModelDisallowedForClient(
    clientAuth: AuthenticatedClientIdentity,
    modelId: string,
  ): boolean {
    if (!modelAccess.isModelEnabled(modelId)) return true;
    try {
      clientKeys.assertModelPermitted(clientAuth, modelId);
      return false;
    } catch (err) {
      if (
        err instanceof GatewayError &&
        err.status === 403 &&
        err.code === "model_not_allowed_for_key"
      ) {
        return true;
      }
      throw err;
    }
  }

  /**
   * Enforce global disabled-model and per-key allowlist rules.
   * When Claude Code 2.1.x sends its implicit default `thinking: { type: "adaptive", display: "omitted" }`
   * on a non-`-think` base model (e.g. `quick-smart` or `quick-balanced`), keep thinking enabled when the
   * `-think` capability is permitted, or cleanly fall back to the base model with thinking `"off"` if only
   * the base model is allowed (preventing spurious 403s on restricted keys/servers).
   * Also locks thinking disabled whenever the caller runs on a base model (`thinkingEffort === "off"`)
   * whose `-think` capability variant is globally disabled or disallowed for `clientAuth`.
   */
  function enforceModelAccessWithAdaptiveFallback(
    clientAuth: AuthenticatedClientIdentity,
    canonicalModelId: string,
    selection: ResolvedModelSelection,
  ): { fallbackToBase: boolean; lockThinkingDisabled: boolean } {
    const effectiveModelId = resolveEffectiveCapabilityModelId(selection);
    let fallbackToBase = false;
    if (selection.implicitAdaptiveOmitted && effectiveModelId !== canonicalModelId) {
      modelAccess.assertModelAllowed(canonicalModelId);
      clientKeys.assertModelPermitted(clientAuth, canonicalModelId);
      try {
        modelAccess.assertModelAllowed(effectiveModelId);
        clientKeys.assertModelPermitted(clientAuth, effectiveModelId);
      } catch (err) {
        if (
          err instanceof GatewayError &&
          err.status === 403 &&
          (err.code === "model_disabled" || err.code === "model_not_allowed_for_key")
        ) {
          selection.thinkingEffort = "off";
          selection.explicitThinkingEffort = true;
          fallbackToBase = true;
        } else {
          throw err;
        }
      }
    } else {
      modelAccess.assertModelAllowed(canonicalModelId);
      modelAccess.assertModelAllowed(effectiveModelId);
      clientKeys.assertModelPermitted(clientAuth, canonicalModelId);
      clientKeys.assertModelPermitted(clientAuth, effectiveModelId);
    }

    let lockThinkingDisabled = fallbackToBase;
    if (!lockThinkingDisabled && selection.thinkingEffort === "off") {
      const thinkVariantId = resolveEffectiveCapabilityModelId({ ...selection, thinkingEffort: "high" });
      if (
        thinkVariantId !== canonicalModelId &&
        isModelDisallowedForClient(clientAuth, thinkVariantId)
      ) {
        selection.explicitThinkingEffort = true;
        lockThinkingDisabled = true;
      }
    }
    return { fallbackToBase, lockThinkingDisabled };
  }

  const tapStreamWithTrace = (
    events: AsyncGenerator<GatewayStreamEvent, void, unknown>,
    traceId: string | null,

    clientKeyId?: string,
  ): AsyncGenerator<GatewayStreamEvent, void, unknown> =>
    tapStreamWithTraceCore(events, traceId, clientKeyId, { traceLogger, clientKeys, showThinkingContent: config.showThinkingContent });


  const tapStreamWithLedger = (
    events: AsyncGenerator<GatewayStreamEvent, void, unknown>,
    info: LedgerTapInfo,
  ): AsyncGenerator<GatewayStreamEvent, void, unknown> =>
    tapStreamWithLedgerCore(events, info, { traceLogger, usageLedger });

  const syncKeyQuotas = async (opts: {
    includeDisabled?: boolean;
    forceRefresh?: boolean;
    bypassCooldown?: boolean;
    includeRecoveryProbes?: boolean;
    includeRescuableAuthProbes?: boolean;
    slotIds?: string[];
  } = {}) => {
    const managed = keyPool.allManagedKeys();
    const slotFilter = opts.slotIds?.length ? new Set(opts.slotIds.map((id) => keyPool.resolveSlotId(id))) : null;
    const targetManaged = slotFilter
      ? managed.filter((m) => slotFilter.has(m.slotId))
      : opts.includeDisabled
        ? managed
        : managed.filter((m) => m.enabled);
    const rawKeys = targetManaged.length > 0
      ? targetManaged.map((m) => m.rawKey)
      : [];
    if (opts.includeRecoveryProbes && !slotFilter) {
      for (const k of keyPool.recoveryProbeKeys({ includeRescuableAuth: Boolean(opts.includeRescuableAuthProbes) })) {
        if (!rawKeys.includes(k)) rawKeys.push(k);
      }
    }

    const reports = await fetchAllAccountQuotas(rawKeys, {
      forceRefresh: opts.forceRefresh,
      bypassCooldown: opts.bypassCooldown,
      fetcher: options.quotaHttpFetcher,
      meFetcher: options.meFetcher,
      proxyByKey: (k) => keyPool.proxyUrlForKey(k),
    });

    const annotatedReports = reports.map((rep, idx) => {
      const rawKey = rawKeys[idx];
      const allNow = keyPool.allManagedKeys();
      const matchedSlot =
        (rawKey ? allNow.find((m) => m.rawKey === rawKey) : undefined) ||
        (targetManaged[idx]
          ? allNow.find((m) => m.slotId === keyPool.resolveSlotId(targetManaged[idx]!.slotId))
          : undefined);
      const slotId = matchedSlot?.slotId ?? (targetManaged[idx] ? keyPool.resolveSlotId(targetManaged[idx]!.slotId) : undefined);
      return slotId ? { ...rep, slotId } : rep;
    });

    rawKeys.forEach((rawKey, idx) => {
      const rep = annotatedReports[idx];
      if (rep) {
        keyPool.updateSlotQuotaCache(rawKey, rep.identity, rep.quota, rep.bot, {
          cloudSessionCount: rep.cloudSessionCount,
          tokenRemainingSec: rep.tokenRemainingSec,
          capabilities: rep.capabilities,
          syncError: rep.status === "error" ? (rep.error || "Sync failed") : null,
        });
        if (rep.status === "error" && (isPermanentOAuthRevocationError(rep.error) || isAccountSuspendedError(rep.error))) {
          keyPool.reportAuthFailure(
            rawKey,
            rep.error || "OAuth token revoked/expired (invalid_grant) — please re-authorize",
            {
              permanent: true,
              fromQuotaSync: true,
            },
          );
        }
        const detectedEmail = rep.identity?.userEmail;
        if (detectedEmail && detectedEmail.includes("@")) {
          const allNow = keyPool.allManagedKeys();
          const slot =
            allNow.find((m) => m.rawKey === rawKey) ||
            (targetManaged[idx]
              ? allNow.find((m) => m.slotId === keyPool.resolveSlotId(targetManaged[idx]!.slotId))
              : undefined);
          const curLabel = (slot?.label || "").trim();
          const isLegacyMaskedEmailLabel = /^[^\s@]+\*\*\*[^\s@]*@[^\s@]+$/.test(curLabel);
          if (slot && (!curLabel || /^(Account #\d+|AWS #[A-Za-z0-9]+)$/i.test(curLabel) || isLegacyMaskedEmailLabel)) {
            keyPool.updateSlotMeta(slot.slotId, { label: detectedEmail.trim() });
          }
        }
      }
    });
    return annotatedReports;
  };


  // Upstream quota is fetched on explicit admin action AND as a single debounced one-shot probe
  // when an account trips runtime quota exhaustion (so 5h burst trips immediately learn AWS's exact resume_in_minutes).
  keyPool.setOnQuotaExhausted((slotId) => {
    void syncKeyQuotas({ includeDisabled: true, forceRefresh: true, bypassCooldown: true, slotIds: [slotId] }).catch(() => undefined);
  });

  // Feature-branch bounded inference admission (global + per-session lanes).
  const admission = new RequestAdmission({
    maxConcurrent: config.globalMaxConcurrent ?? 20,
    maxQueued: config.maxQueuedRequests ?? 200,
    waitTimeoutMs: config.queueWaitTimeoutMs ?? 30000,
  });
  const sessionAdmission = new RequestAdmission({
    maxConcurrent: config.globalMaxConcurrent ?? 20,
    maxQueued: config.globalMaxConcurrent ?? 20,
    waitTimeoutMs: config.queueWaitTimeoutMs ?? 30000,
  });

  const activeByClientKey = new Map<string, number>();
  const activeByClientKeyIp = new Map<string, number>();

  const server = http.createServer({ maxHeaderSize: 16_384 }, async (req, res) => {
    const normalizedRoute = normalizeRoutePath(req.url);
    const noCacheRoute = splitNoCacheRoutePrefix(normalizedRoute);
    const route = noCacheRoute.route;
    // Route-level opt-out (`/nocache/v1/...`) reuses the header channel so every protocol
    // parser picks it up without new plumbing.
    if (noCacheRoute.noCache) req.headers[NO_CACHE_HEADER] = "1";
    const adminSurface = isAdminSurfaceRoute(route, config.dashboardPath);

    if (req.method === "OPTIONS") {
      if (adminSurface) {
        res.writeHead(204, SECURITY_HEADERS);
      } else {
        const staticCorsHeaders =
          "authorization, content-type, x-api-key, anthropic-version, anthropic-beta, anthropic-dangerous-direct-browser-access, openai-beta, openai-organization, openai-project, x-session-id, session-id, x-conversation-id, openai-conversation-id, x-session-affinity, x-no-cache, x-stainless-lang, x-stainless-package-version, x-stainless-os, x-stainless-arch, x-stainless-runtime, x-stainless-runtime-version, x-stainless-retry-count, x-stainless-timeout, x-stainless-helper-method, http-referer, x-title, x-request-id";
        const reqCorsHdrRaw = Array.isArray(req.headers["access-control-request-headers"])
          ? req.headers["access-control-request-headers"].join(", ")
          : String(req.headers["access-control-request-headers"] || "");
        const sanitizedReqHdrs = reqCorsHdrRaw
          .replace(/[\r\n\x00-\x1f\x7f]/g, "")
          .replace(/[^a-zA-Z0-9_,\-\s]/g, "")
          .trim()
          .slice(0, 1024);
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": sanitizedReqHdrs || staticCorsHeaders,
          "access-control-max-age": "86400",
          ...(sanitizedReqHdrs ? { vary: "Access-Control-Request-Headers" } : {}),
          ...SECURITY_HEADERS
        });
      }
      res.end();
      return;
    }

    const protocolEntry = PROTOCOL_ROUTES[route];
    const protocolAdapter = protocolEntry?.adapter;
    const isModelsRoute = /^(?:\/v1)?\/models(?:\/.+)?$/.test(route);
    const anthropicModels = isModelsRoute && isAnthropicCaller(req);
    const useAnthropicError = protocolAdapter?.errorFormat === "anthropic"
      || anthropicModels
      || route === "/v1/messages/count_tokens"
      || route === "/messages/count_tokens";

    const abortController = new AbortController();
    const requestDeadline = setTimeout(() => abortController.abort(new Error("Gateway request deadline exceeded")), config.runMaxTimeoutMs);
    const clearDeadline = () => clearTimeout(requestDeadline);
    res.once("finish", clearDeadline);
    res.once("close", clearDeadline);
    req.on("aborted", () => abortController.abort(new Error("Client aborted HTTP request")));
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort(new Error("Client closed HTTP connection before response completed"));
      }
    });

    try {
      if (route === "/favicon.ico" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(204);
        res.end();
        return;
      }

      // Claude Code CLI startup connectivity probe (`HEAD /api/hello` / `GET /api/hello`)
      if (route === "/api/hello" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : '{"message":"hello"}');
        return;
      }

      // 1. Liveness Probe (`/health` & `/healthz`)
      if ((route === "/health" || route === "/healthz") && (req.method === "GET" || req.method === "HEAD")) {
        const detailed = isDirectLoopbackRequest(req);
        sendJson(res, 200, {
          ok: true,
          ...(detailed
            ? {
              service: "aws-quick2api",
              version: readPackageVersion(),
              uptimeSeconds: Math.floor(process.uptime()),
              enabledKeys: keyPool.enabledKeyCount(),
              ...engine.runtimeStats()
            }
            : {})
        });
        return;
      }

      // 2. Optional Decoupled Web Console & Admin API (`src/web/admin-routes.ts`)
      if (config.enableDashboard) {
        const handledByWeb = await tryHandleWebAdminRoute(req, res, route, abortController.signal, {
          config,
          adminAuth,
          engine,
          keyPool,
          clientKeys,
          modelAccess,
          usageTracker,
          usageLedger,
          traceLogger,
          admission,
          modelListFetcher: options.modelListFetcher,
          sessionRpcFetcher: options.sessionRpcFetcher,
          onDemandFetcher: options.quotaHttpFetcher,
          selfUpdateFetcher: options.selfUpdateFetcher,
          requestSelfUpdateRestart: options.requestSelfUpdateRestart,
          syncKeyQuotas,
          tapStreamWithTrace,
          extractClientCredential,
          readJsonBody: (r, max) => readJsonBody(r, res, max),
          sendJson,
          sendHtml
        });
        if (handledByWeb) return;
      }

      // 3. Standard Protocol Layer: Models Catalog (`GET /v1/models` & `/v1/models/:id`)
      if ((route === "/v1/models" || route === "/models") && req.method === "GET") {
        const clientAuth = authenticateProtocolClient(req, { checkQuotaCap: false });
        const catalogKey =
          keyPool.enabledKeyCount(clientAuth.accountGroup) > 0
            ? keyPool.peekKeyForCatalog(clientAuth.accountGroup)
            : "";
        const models = await listLiveModels(catalogKey, options.modelListFetcher, { taskLaneEnabled: keyPool.getSettings().taskLaneEnabled });
        const globallyEnabled = modelAccess.filterOpenAiModels(
          formatOpenAiModelList(filterTaskLaneModels(models, keyPool.getSettings().taskLaneEnabled))
        );
        const permittedForKey = clientKeys.filterModelsForClient(clientAuth, globallyEnabled);
        // Client catalog is pinned to the public `claude-*` space: `quick-*` ids, real upstream
        // model names and vendor labels are projected away (and duplicates collapsed).
        const publicModels: ReturnType<typeof formatOpenAiModelList> = [];
        const seenPublicIds = new Set<string>();
        for (const entry of permittedForKey) {
          const projected = toPublicModelEntry(entry);
          if (!projected || seenPublicIds.has(projected.id)) continue;
          seenPublicIds.add(projected.id);
          publicModels.push(projected);
        }
        // Operator-defined mappings are public models in their own right: without this an added
        // mapping would route traffic but never show up in the client catalog or model permissions.
        const mappingStore = getActiveModelMappingStore();
        for (const mapping of mappingStore?.enabledUserExternals() ?? []) {
          // Operator-chosen ids pass through verbatim: an alias such as `my-opus-lane` is a public
          // model name in its own right, not something to re-project into the claude-* space.
          const publicId = mapping.external.trim();
          if (!publicId || seenPublicIds.has(publicId)) continue;
          seenPublicIds.add(publicId);
          const template = publicModels[0];
          publicModels.push({
            ...(template ?? { object: "model", owned_by: "aws-quick" }),
            id: publicId,
            created: template?.created ?? 0,
            display_name: publicId
          } as (typeof publicModels)[number]);
        }
        const modelCorsHeaders = { "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS };
        if (isAnthropicCaller(req)) {
          const data = publicModels.map(anthropicModelEntry);
          sendJson(
            res,
            200,
            { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null },
            { allowCors: true, extraHeaders: modelCorsHeaders }
          );
          return;
        }
        sendJson(res, 200, { object: "list", data: publicModels }, { allowCors: true, extraHeaders: modelCorsHeaders });
        return;
      }

      const modelDetailMatch = /^(?:\/v1)?\/models\/(.+)$/.exec(route);
      if (modelDetailMatch && req.method === "GET") {
        const clientAuth = authenticateProtocolClient(req, { checkQuotaCap: false });
        let targetId: string;
        try {
          targetId = decodeURIComponent(modelDetailMatch[1]!);
        } catch {
          throw new GatewayError("Malformed model identifier.", 400, "invalid_request_error", "model");
        }
        const catalogKey =
          keyPool.enabledKeyCount(clientAuth.accountGroup) > 0
            ? keyPool.peekKeyForCatalog(clientAuth.accountGroup)
            : "";
        const rawModels = await listLiveModels(catalogKey, options.modelListFetcher, { taskLaneEnabled: keyPool.getSettings().taskLaneEnabled });
        const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
        const canonicalId = resolveKnownModelId(targetId, { taskLaneEnabled });
        if (!canonicalId) {
          throw new GatewayError(`Model '${targetId}' not found.`, 404, "model_not_found", "model");
        }
        const models = formatOpenAiModelList(filterTaskLaneModels(rawModels, taskLaneEnabled));
        // The catalog advertises Claude-style ids while `canonicalId` is the internal `quick-*`
        // identity, so alias/variant lookups match on the public projection too.
        const canonicalPublicId = resolveModelRoute(targetId, {}, { taskLaneEnabled }).canonicalModel;
        const publicTargetId = publicModelId(targetId) ?? publicModelId(canonicalPublicId) ?? publicModelId(canonicalId);
        // Variant/alias ids such as `quick-balanced[effort=high]` or `quick/claude-opus-4-6-high` are accepted by POST; accept them here too.
        const found =
          models.find((m) => m.id === targetId) ??
          (() => {
            const base = models.find((m) => m.id === canonicalPublicId) ?? models.find((m) => m.id === canonicalId);
            return base ? { ...base, id: targetId } : undefined;
          })();
        if (!found) {
          throw new GatewayError(`Model '${targetId}' not found.`, 404, "model_not_found", "model");
        }
        const { selection: detailSelection } = resolveModelSelection(targetId, {}, undefined, {
          taskLaneEnabled: keyPool.getSettings().taskLaneEnabled,
        });
        const effectiveDetailId = resolveEffectiveCapabilityModelId(detailSelection);
        modelAccess.assertModelAllowed(canonicalId);
        modelAccess.assertModelAllowed(effectiveDetailId);
        clientKeys.assertModelPermitted(clientAuth, canonicalId);
        clientKeys.assertModelPermitted(clientAuth, effectiveDetailId);
        const projected = toPublicModelEntry(found);
        if (!projected) {
          throw new GatewayError(`Model '${targetId}' not found.`, 404, "model_not_found", "model");
        }
        const publicEntry = publicTargetId ? { ...projected, id: publicTargetId } : projected;
        sendJson(res, 200, anthropicModels ? anthropicModelEntry(publicEntry) : publicEntry, {
          allowCors: true,
          extraHeaders: { "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS },
        });
        return;
      }

      // 4. Standard Protocol Layer: Anthropic Token Estimation (`POST /v1/messages/count_tokens`)
      if ((route === "/v1/messages/count_tokens" || route === "/messages/count_tokens") && req.method === "POST") {
        const clientAuth = authenticateProtocolClient(req, { checkQuotaCap: false });

        const body = await readJsonBody(req, res, config.maxBodyBytes);
        const rawCountModel =
          body && typeof body === "object" && "model" in body
            ? (body as { model?: unknown }).model
            : undefined;
        if (typeof rawCountModel === "string" && rawCountModel.trim()) {
          const trimmedCountModel = rawCountModel.trim();
          if (trimmedCountModel.length > 256) {
            throw new GatewayError("`model` must be 256 characters or fewer.", 400, "invalid_request_error", "model");

          }
          const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
          const canonicalModelId = resolveKnownModelId(trimmedCountModel, { taskLaneEnabled }) ?? trimmedCountModel;
          await assertModelExists(canonicalModelId, clientAuth.accountGroup);
          const countBodyObj =
            body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
          const { selection: countSelection } = resolveModelSelection(trimmedCountModel, countBodyObj, undefined, {
            taskLaneEnabled,
          });
          enforceModelAccessWithAdaptiveFallback(clientAuth, canonicalModelId, countSelection);
        }
        sendJson(res, 200, { input_tokens: estimateAnthropicTokens(body) }, {
          allowCors: true,
          extraHeaders: { "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS },
        });
        return;
      }

      // 5. Standard Protocol Layer: OpenAI Chat, OpenAI Responses & Anthropic Messages
      if (protocolEntry && protocolAdapter && req.method === "POST") {
        const clientAuth = authenticateProtocolClient(req, { checkQuotaCap: true });
        const body = await readJsonBody(req, res, config.maxBodyBytes);
        const turn = protocolAdapter.parse(body, req.headers, abortController.signal);
        applyNoCacheRequestIsolation(turn);
        const clientKeyId = clientAuth.kind === "gateway_key" ? clientAuth.keyId : undefined;

        const reqClientIp = clientIpOf(req, config.trustProxy) || "unknown";
        turn.modelRoute = resolveModelRoute(turn.requestedModel, turn.rawBody, {
          taskLaneEnabled: keyPool.getSettings().taskLaneEnabled,
          allowAdvanced: process.env.ENABLE_ADVANCED_MODEL === "true",
        });
        // A mapping-level `noCache` only becomes known once the route resolves, so apply the same
        // isolation again here; it must clear sticky/warm state exactly like the header and suffix.
        if (turn.modelRoute.noCache && !turn.noCache) {
          turn.noCache = true;
          applyNoCacheRequestIsolation(turn);
        }
        turn.scope = `${clientKeyId ?? "master"}:ip_${clientIpScopeTagOf(reqClientIp)}`;
        if (turn.conversationKey) {
          turn.conversationKey = `${turn.scope}:${turn.modelRoute.canonicalModel}:${turn.modelRoute.thinkingEffort}:${turn.conversationKey}`;
        }
        const concurrencyLimit = clientKeyId ? clientKeys.concurrencyLimitFor(clientKeyId, config.clientKeyMaxConcurrent) : 0;
        const perIpConcurrencyLimit = clientKeyId ? clientKeys.perIpConcurrencyLimitFor(clientKeyId) : 0;
        const perIpBucketKey =
          clientKeyId && perIpConcurrencyLimit > 0
            ? `${clientKeyId}\0${reqClientIp}`
            : "";

        // Atomic pre-checks before mutating any counter: 1) Per-IP concurrency -> 2) Key-wide concurrency.
        if (perIpBucketKey) {
          const activeIp = activeByClientKeyIp.get(perIpBucketKey) ?? 0;
          if (activeIp >= perIpConcurrencyLimit) {
            throw new GatewayError(
              `Too many concurrent requests from your IP for this API key (limit ${perIpConcurrencyLimit} per IP).`,
              429,
              "ip_concurrency_limit_exceeded",
              undefined,
              3,
            );
          }
        }
        if (clientKeyId && concurrencyLimit > 0) {
          const active = activeByClientKey.get(clientKeyId) ?? 0;
          if (active >= concurrencyLimit) {
            throw new GatewayError(
              `Too many concurrent requests for this API key (limit ${concurrencyLimit}).`,
              429,
              "concurrency_limit_exceeded",
              undefined,
              2,
            );
          }
        }

        // Bail out before mutating concurrency counters if client already disconnected during body read.
        if (res.closed || res.writableEnded || abortController.signal.aborted) {
          return;
        }

        // Both gates passed — increment active counters atomically and guarantee release via BOTH
        // socket lifecycle listeners AND `try ... finally` (eliminating early-disconnect counter leaks).
        const trackKeyConc = Boolean(clientKeyId && concurrencyLimit > 0);
        const trackIpConc = Boolean(perIpBucketKey);
        if (trackKeyConc && clientKeyId) {
          activeByClientKey.set(clientKeyId, (activeByClientKey.get(clientKeyId) ?? 0) + 1);
        }
        if (trackIpConc) {
          activeByClientKeyIp.set(perIpBucketKey, (activeByClientKeyIp.get(perIpBucketKey) ?? 0) + 1);
        }
        let releaseConcurrency: (() => void) | undefined;
        if (trackKeyConc || trackIpConc) {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            if (trackKeyConc && clientKeyId) {
              const n = (activeByClientKey.get(clientKeyId) ?? 1) - 1;
              if (n <= 0) activeByClientKey.delete(clientKeyId);
              else activeByClientKey.set(clientKeyId, n);
            }
            if (trackIpConc) {
              const n = (activeByClientKeyIp.get(perIpBucketKey) ?? 1) - 1;
              if (n <= 0) activeByClientKeyIp.delete(perIpBucketKey);
              else activeByClientKeyIp.set(perIpBucketKey, n);
            }
          };
          releaseConcurrency = release;
          res.once("close", release);
          res.once("finish", release);
        }
        // Feature-branch bounded admission: global account-pool capacity plus one lane per explicit session.
        const releaseAdmission = await admission.acquire({
          clientKey: clientKeyId ?? "master",
          clientLimit: 0,
          signal: abortController.signal,
        });
        let releaseSession: (() => void) | undefined;
        const sessionId = explicitSessionKey(req.headers, turn.rawBody);
        if (sessionId) {
          releaseSession = await sessionAdmission.acquire({
            clientKey: turn.scope,
            clientLimit: 0,
            sessionKey: `${turn.scope}:${sessionId}`,
            signal: abortController.signal,
          });
        }
        try {
          const ua = sanitizeUserAgent(req.headers["user-agent"]);
          const recordedIp = config.recordClientIp !== false ? clientIpOf(req, config.trustProxy) : "";
          const traceId = config.enableDashboard
            ? traceLogger.startTrace(protocolEntry.tag, turn, {
              keyId: clientKeyId,
              keyName: clientAuth.keyName,
              ...(clientAuth.accountGroup ? { accountGroup: clientAuth.accountGroup } : {}),
              clientIp: recordedIp,
              userAgent: ua,
            })
            : null;
          let reqSelection: ResolvedModelSelection;
          try {
            const taskLaneEnabled = keyPool.getSettings().taskLaneEnabled;
            const canonicalModelId = resolveKnownModelId(turn.requestedModel, { taskLaneEnabled }) ?? turn.requestedModel;
            await assertModelExists(canonicalModelId, clientAuth.accountGroup);
            reqSelection = resolveModelSelection(turn.requestedModel, turn.rawBody, undefined, {
              taskLaneEnabled,
            }).selection;
            const { lockThinkingDisabled } = enforceModelAccessWithAdaptiveFallback(
              clientAuth,
              canonicalModelId,
              reqSelection,
            );
            if (lockThinkingDisabled) {
              // Lock thinking explicitly disabled so `engine.ts` (`explicitThinkingEffort=true`) cannot
              // silently upgrade a disabled/disallowed `-think` capability to `"low"` via
              // `SMART_TOOLS_DEFAULT_LOW_EFFORT=true` or `tool_soft_refusal_retry`, even when `rawBody`
              // had no `thinking` field.
              turn.rawBody = { ...(turn.rawBody ?? {}), thinking: { type: "disabled" } };
            }

            clientKeys.tryReserveRequest(clientKeyId);
          } catch (err) {
            const gwErr = mapSdkError(err);
            traceLogger.finishError(traceId, gwErr.status, gwErr.message);
            throw gwErr;
          }

          const ledgerMeta = { account: "", execMode: "", usedProxy: false, startedAt: Date.now() };
          const sanitizeHeaderVal = (v?: string): string | undefined => {
            if (!v) return undefined;
            const clean = v.replace(/[^\x21-\x7e]/g, "").slice(0, 128);
            return clean || undefined;
          };
          const routingHeadersState: { mode?: string; effort?: string; routedModel?: string } = {};
          const buildProtocolResponseHeaders = (): Record<string, string> => {
            const mode = sanitizeHeaderVal(routingHeadersState.mode);
            const effort = sanitizeHeaderVal(routingHeadersState.effort);
            // Clients only ever see their own Claude-shaped routing target; the observed upstream
            // model (which may differ) stays in admin telemetry.
            const routedModel = publicModelId(turn.modelRoute?.canonicalModel);
            const routeMeta = turn.modelRoute;
            const visibleThinking = config.showThinkingContent === true;
            return {
              ...ignoredParamsHeader(turn.rawBody),
              "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS,
              ...(mode ? { [CLIENT_HEADER_MODE]: mode } : {}),
              ...(effort ? { [CLIENT_HEADER_EFFORT]: effort } : {}),
              ...(routedModel ? { [CLIENT_HEADER_ROUTED_MODEL]: routedModel } : {}),
              ...(routeMeta?.agentMode ? { [CLIENT_HEADER_AGENT_MODE]: sanitizeHeaderVal(routeMeta.agentMode) } : {}),
              ...(routeMeta ? { [CLIENT_HEADER_THINKING_EFFORT]: sanitizeHeaderVal(String(routeMeta.thinkingEffort)) } : {}),
              [CLIENT_HEADER_THINKING_VISIBLE]: String(visibleThinking),
              ...(routeMeta?.normalizations?.length ? { [CLIENT_HEADER_NORMALIZED]: sanitizeHeaderVal(routeMeta.normalizations.join(", ")) } : {}),
            };
          };
          let flushEarlyArmed: boolean | undefined;
          let flushEarlyListener: ((armed: boolean) => void) | null = null;
          const setFlushEarlyArmed = (armed: boolean) => {
            flushEarlyArmed = armed;
            flushEarlyListener?.(armed);
          };
          const flushEarlyController = {
            subscribe(cb: (armed: boolean) => void) {
              flushEarlyListener = cb;
              if (flushEarlyArmed !== undefined) cb(flushEarlyArmed);
              return () => {
                if (flushEarlyListener === cb) flushEarlyListener = null;
              };
            },
          };
          const rawEvents = options.turnExecutor
            ? options.turnExecutor(turn, keyPool)
            : engine.executeTurnWithPool(
            turn,
            keyPool,
            (meta) => {
              traceLogger.bindExecutionMeta(traceId, meta);
              ledgerMeta.account = meta.accountLabel || meta.maskedKey;
              ledgerMeta.execMode = meta.execMode;
              ledgerMeta.usedProxy = Boolean(meta.usedProxy);
              if (meta.agentMode) routingHeadersState.mode = meta.agentMode;
              if (meta.thinkingEffort) routingHeadersState.effort = meta.thinkingEffort;
              if (meta.flushEarlyReady === false) {
                routingHeadersState.routedModel = undefined;
              }
              if (meta.resolvedModel) {
                routingHeadersState.routedModel = meta.resolvedModel;
              } else if (!routingHeadersState.routedModel && meta.agentMode) {
                const hinted = engine.getObservedModelHint(meta.slotId || "", meta.agentMode);
                if (hinted) routingHeadersState.routedModel = hinted;
              }
              if (meta.flushEarlyReady !== undefined) {
                setFlushEarlyArmed(meta.flushEarlyReady !== false);
              }
            },
            { accountGroup: clientAuth.accountGroup },
            );
          // Telemetry taps (trace + ledger) run BEFORE client sanitation so the admin console keeps
          // the real routed model, while protocol adapters only ever see client-safe events.
          const events = sanitizeClientStreamEvents(
            tapStreamWithLedger(
              tapStreamWithTrace(rawEvents, traceId, clientKeyId),
              {
                traceId,
                model: turn.requestedModel,
                key: clientAuth.keyName || "master",
                ip: recordedIp,
                ua,
                protocol: protocolEntry.tag,
                stream: Boolean(turn.stream),
                meta: ledgerMeta
              }
            )
          );

          if (turn.stream) {
            let flushEarly = false;
            if (keyPool.enabledKeyCount(clientAuth.accountGroup) > 0) {
              if (
                (protocolEntry.tag === "anthropic-messages" && turn.tools.length > 0) ||
                turn.images.length > 0 ||
                (turn.files && turn.files.length > 0) ||
                reqSelection.agentMode === "smart" ||
                reqSelection.agentMode === "advanced" ||
                (Boolean(reqSelection.thinkingEffort) && reqSelection.thinkingEffort !== "off")
              ) {
                flushEarly = true;
              } else {
                const transcriptStr = turn.fullTranscriptText || "";
                const sysStr = turn.systemPrompt || "";
                // Fast UTF-16 length lower-bound avoids UTF-8 byte scans and `JSON.stringify(turn.tools)` on large payloads.
                if (transcriptStr.length + sysStr.length > SSE_EARLY_FLUSH_BYTES) {
                  flushEarly = true;
                } else {
                  const textBytes = Buffer.byteLength(transcriptStr, "utf8") + Buffer.byteLength(sysStr, "utf8");
                  if (textBytes > SSE_EARLY_FLUSH_BYTES) {
                    flushEarly = true;
                  } else if (turn.tools.length > 0) {
                    flushEarly = textBytes + Buffer.byteLength(JSON.stringify(turn.tools), "utf8") > SSE_EARLY_FLUSH_BYTES;
                  }
                }
              }
            }

            await pipeSseStream(
              res,
              protocolAdapter.streamSse(events, turn),
              (err) => protocolAdapter.formatSseErrorFrame(mapSdkError(err).clientSafe()),

              buildProtocolResponseHeaders,
              {
                flushEarly,
                ...(flushEarly
                  ? {
                    flushEarlyController,
                    ...(options.flushEarlyDelayMs !== undefined ? { flushEarlyDelayMs: options.flushEarlyDelayMs } : {}),
                    ...(options.flushEarlyMaxTotalWaitMs !== undefined
                      ? { flushEarlyMaxTotalWaitMs: options.flushEarlyMaxTotalWaitMs }
                      : {}),
                  }
                  : {}),
                ...(protocolEntry.tag === "anthropic-messages"
                  ? { postStartKeepAliveFrame: 'event: ping\ndata: {"type":"ping"}\n\n' }
                  : {}),
              }
            );
          } else {
            const json = await protocolAdapter.collectJson(events, turn);
            sendJson(res, 200, json, { allowCors: true, extraHeaders: buildProtocolResponseHeaders() });
          }
          return;
        } finally {
          releaseSession?.();
          releaseAdmission();
          releaseConcurrency?.();
        }

      }

      const allow = isModelsRoute
        ? "GET, OPTIONS"
        : protocolEntry || route === "/v1/messages/count_tokens" || route === "/messages/count_tokens"
          ? "POST, OPTIONS"
          : "";
      if (allow) {
        throw Object.assign(new GatewayError(`Method ${req.method} not allowed for ${route}.`, 405, "method_not_allowed"), { allow });
      }
      throw new GatewayError(`Unsupported endpoint: ${req.method} ${route}`, 404, "not_found");
    } catch (err) {
      let gwErr = mapSdkError(err);
      if (adminSurface) {
        gwErr = localizeAdminError(gwErr, resolveAdminLang(req));
      } else {
        // Protocol clients only ever see neutral wording: AWS service names, hosts, regions,
        // slot ids, account ids and real upstream model ids stay admin-side.
        gwErr = gwErr.clientSafe();
      }
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendJson(
        res,
        gwErr.status,
        useAnthropicError ? formatAnthropicError(gwErr) : formatOpenAiError(gwErr),
        {
          allowCors: !adminSurface,
          extraHeaders: {
            ...(adminSurface ? {} : { "access-control-expose-headers": CLIENT_CORS_EXPOSE_HEADERS }),
            ...(gwErr.status === 429
              ? { "retry-after": String(gwErr.retryAfter ?? (gwErr.code === "api_key_quota_exceeded" ? 3600 : 5)) }
              : gwErr.status === 503 && gwErr.retryAfter
                ? { "retry-after": String(gwErr.retryAfter) }
                : {}),
            ...((gwErr as { allow?: string }).allow ? { allow: (gwErr as { allow?: string }).allow! } : {})
          }
        }
      );
    }
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = Math.max(120_000, config.runMaxTimeoutMs + 30_000);
  server.keepAliveTimeout = 65_000;

  let closePromise: Promise<void> | null = null;
  return {
    server,
    admission,
    engine,
    keyPool,
    clientKeys,
    modelAccess,
    usageTracker,
    usageLedger,
    traceLogger,

    close: () => {
      if (!closePromise) {
        closePromise = (async () => {
          limitQuotaProbe.close();
        admission.close();
        sessionAdmission.close();
        closeAllOAuthServers();
          // Stop accepting new HTTP requests first before disposing upstream engine & draining sockets
          const serverCloseDone = new Promise<void>((resolve) => server.close(() => resolve()));
          await engine.disposeAll();
          server.closeAllConnections?.();
          await serverCloseDone;
          await keyPool.flushStateAsync().catch(() => { });
          await keyPool.flushEnvMirrorAsync().catch(() => { });
          keyPool.dispose();
          await clientKeys.flushAsync().catch(() => { });
          clientKeys.flushStatsToDisk();
          await usageLedger.flushAsync().catch(() => { });
          usageLedger.flush();
          await traceLogger.flushAsync().catch(() => { });
          traceLogger.flush();
        })();
      }
      return closePromise;

    }
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();
if (isMain) {
  let envFilePath: string | undefined;
  let config: GatewayConfig;
  try {
    envFilePath = loadDotEnv();
    config = loadConfigFromEnv(process.env, envFilePath);
    assertDataDirWritable(config.dataDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    console.error(
      JSON.stringify({
        event: "gateway_refused_to_start",
        reason: err instanceof Error ? err.message : String(err),
        ...(code === "EACCES"
          ? { hint: "Permission denied reading/writing .env or data directory. If upgrading Docker to v0.1.16+ (non-root uid 1000), run: chown -R 1000:1000 data .env" }
          : code === "EROFS"
            ? { hint: "Data directory is mounted read-only (EROFS). Remove ':ro' from the /app/data volume mount in Docker or docker-compose.yml." }
            : {}),
      }),
    );
    process.exit(1);
  }
  if (!isDockerDataDirMounted(config.dataDir)) {
    console.warn(
      JSON.stringify({
        event: "data_dir_not_mounted_warning",
        dataDir: config.dataDir,
        note: "Running inside Docker without a persistent volume mounted at DATA_DIR. Structural account edits will best-effort mirror to .env when writable, but sub-keys, usage ledger, and quota state will reset on container recreate. Mount `-v ./data:/app/data` (or use docker-compose.yml).",
      }),
    );
  }
  const insecureIssues = findInsecurePlaceholderConfig(config);
  if (insecureIssues.length > 0) {
    console.error(
      JSON.stringify({
        event: "gateway_refused_to_start",
        reason: "Refusing to start with documented placeholder secrets.",
        issues: insecureIssues
      })
    );
    process.exit(1);
  }
  let instance: ReturnType<typeof createGatewayServer>;
  let selfUpdateRestartScheduled = false;
  const triggerSelfUpdateRestart = () => {
    if (selfUpdateRestartScheduled) return;
    selfUpdateRestartScheduled = true;
    console.log(JSON.stringify({ event: "gateway_self_update_restart" }));
    try {
      process.send?.({ type: "self_update_restart" });
    } catch {
      // ignore if IPC channel closed
    }
    setTimeout(async () => {
      try {
        await instance.close();
      } catch {
        // ensure exit even if close throws
      }
      process.exit(EXIT_CODE_SELF_UPDATE_RESTART);
    }, 250);
  };
  try {
    instance = createGatewayServer({ config, requestSelfUpdateRestart: triggerSelfUpdateRestart });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    console.error(
      JSON.stringify({
        event: "gateway_refused_to_start",
        reason: err instanceof Error ? err.message : String(err),
        ...(code === "EACCES"
          ? { hint: "Permission denied accessing data directory or .env. If upgrading Docker to v0.1.16+ (non-root uid 1000), run: chown -R 1000:1000 data .env" }
          : {}),
      }),
    );
    process.exit(1);
  }
  const storedPlaceholderKeys = instance.clientKeys
    .listKeys()
    .filter((k) => k.enabled && isPlaceholderSecret(instance.clientKeys.revealKeyToken(k.id)));
  if (storedPlaceholderKeys.length > 0) {
    console.error(
      JSON.stringify({
        event: "gateway_refused_to_start",
        reason: "Refusing to start with an enabled placeholder key still stored in gateway-keys.json.",
        keyNames: storedPlaceholderKeys.map((k) => k.name),
        hint: "Delete or disable the placeholder key in gateway-keys.json (or remove the file to auto-generate a strong random key).",
      }),
    );
    process.exit(1);
  }
  for (const ev of instance.clientKeys.startupEvents) {
    console.log(JSON.stringify(ev));
  }
  if (instance.clientKeys.listKeys().length === 0) {
    if (config.enableDashboard) {
      try {
        instance.clientKeys.createKey({ name: "Default Key (Auto-Generated)" });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        console.error(
          JSON.stringify({
            event: "gateway_refused_to_start",
            reason: err instanceof Error ? err.message : String(err),
            ...(code === "EACCES"
              ? { hint: "Permission denied writing gateway-keys.json in data directory. If using Docker non-root uid 1000, run: chown -R 1000:1000 data" }
              : {}),
          }),
        );
        process.exit(1);
      }
      console.log(
        JSON.stringify({
          event: "gateway_default_key_generated",
          note: "No GATEWAY_TOKEN set; generated a random sk-aq- key. View/copy it in the Web Console -> Sub-Keys."
        })
      );
    } else {
      console.error(
        JSON.stringify({
          event: "gateway_refused_to_start",
          reason: "No client API key configured (open mode is not supported). Set GATEWAY_TOKEN or ADMIN_PASSWORD in .env first."
        })
      );
      process.exit(1);
    }
  }

  const onListenError = (err: Error) => {
    console.error(
      JSON.stringify({
        event: "gateway_refused_to_start",
        reason: err.message,
      }),
    );
    process.exit(1);
  };
  instance.server.once("error", onListenError);
  instance.server.listen({ port: config.port, host: config.host, backlog: 512 }, () => {
    instance.server.off("error", onListenError);
    try {
      process.send?.({ type: "gateway_ready", version: readPackageVersion() });
    } catch {
      // Not supervised via IPC
    }
    console.log(
      JSON.stringify({
        event: "gateway_listening",
        host: config.host,
        port: config.port,
        baseUrl: `http://${config.host}:${config.port}/v1`,
        dashboardEnabled: config.enableDashboard,
        ...(config.enableDashboard
          ? { dashboardUrl: `http://${config.host}:${config.port}${config.dashboardPath}` }
          : {}),
        enabledKeys: instance.keyPool.enabledKeyCount(),
        lbStrategy: config.lbStrategy
      })
    );
    // Non-blocking staggered standby WS + OAuth token pre-warm + auto-replenishment after listen.
    const standbyStartTimer = setTimeout(() => {
      instance.engine.warmStandbyPool(instance.keyPool);
      instance.engine.startStandbyMaintenance(instance.keyPool);
    }, 1_500);
    standbyStartTimer.unref?.();
  });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (sig: string, exitCode = 0) => {
    if (shutdownPromise) return shutdownPromise;
    console.log(JSON.stringify({ event: "gateway_shutdown", signal: sig, exitCode }));
    const hardExitTimer = setTimeout(() => {
      process.exit(exitCode || 1);
    }, 5_000);
    hardExitTimer.unref?.();
    shutdownPromise = (async () => {
      try {
        await instance.close();
      } finally {
        clearTimeout(hardExitTimer);
        process.exit(exitCode);
      }
    })();
    return shutdownPromise;
  };

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error(JSON.stringify({ event: "unhandled_rejection", message: redactSecrets(msg) }));
  });
  process.on("uncaughtException", (err) => {
    console.error(
      JSON.stringify({
        event: "uncaught_exception",
        message: redactSecrets(err.message),
        stack: redactSecrets((err.stack || "").slice(0, 1200)),
      }),
    );
    // Fail-fast exit so corrupted in-memory state never persists and bootstrap.ts auto-rollback triggers cleanly.
    const crashExitTimer = setTimeout(() => process.exit(1), 2_500);
    crashExitTimer.unref?.();
    void shutdown("uncaughtException", 1);
  });

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
}
