import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { estimateUsageCostUsd } from "./model-pricing.js";
import { resolveModelRoute } from "./model-router.js";

/**
 * Price tables are keyed by public `claude-*` ids, while the gateway's internal routing space
 * speaks `quick-*`. Map the latter back to its canonical id so cost estimates do not silently
 * drop to zero for lane-routed requests.
 */
function pricingModelId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^quick[-_/]/i.test(trimmed)) return trimmed;
  try {
    return resolveModelRoute(trimmed).canonicalModel || trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * Metadata-only request ledger behind the console overview. It stores counters per hour and dimension
 * (model / sub-key / client IP / upstream account) plus a short ring of recent requests. It never stores
 * prompts, responses or any message content.
 */

export interface LedgerCounters {
  requests: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  pricedRequests: number;
}

interface Bucket extends LedgerCounters {
  hour: number;
  model: string;
  /** Internal Quick tier selected by the gateway (not exposed in inference responses). */
  routingTier?: string;
  routedModel?: string;
  pricingModel?: string;
  key: string;
  ip: string;
  account: string;
  /** Cache-creation tokens; absent on buckets written before v0.1.42 recorded them. */
  cacheWriteTokens?: number;
}

export interface LedgerRecord {
  at: number;
  /** Optional in-memory/persisted request trace ID so Overview recent rows can open the diagnostics drawer. */
  traceId?: string;
  model: string;
  /** Quick route tier the gateway selected for the request (for example `quick-smart`). */
  routingTier?: string;
  /** Actual underlying upstream model returned by AWS Quick dynamic routing (e.g. claude-opus-5-5). */
  routedModel?: string;
  /** Exact provider model identifier used to match regional price-list entries. */
  pricingModel?: string;
  key: string;
  ip: string;
  account: string;
  accountGroup?: string;
  accountFailoverCount?: number;
  ok: boolean;
  status: number;
  durationMs: number;
  ttftMs?: number;
  execMode?: string;
  usedProxy?: boolean;
  warmFallbackToCold?: boolean;
  usedDefaultSystemAgent?: boolean;
  /** Strictly metadata-only fixed recovery/self-healing tags (never prompt or output text). */
  recoveryEvents?: string[];
  protocol: string;
  stream: boolean;
  /** Sanitized User-Agent (capped); metadata only. */
  ua?: string;
  /** Coarse client label derived from the User-Agent (Kilo / Claude Code / ...). */
  client?: string;
  /** Short 8-char one-way conversation fingerprint; never raw text. */
  conversationHash?: string;
  contextWindow?: number;
  contextPercent?: number;
  toolCount?: number;
  emittedToolCallsCount?: number;
  toolBridge?: "native_outpost" | "xml";
  preloadMs?: number;
  hasThinking?: boolean;
  thinkingEffort?: string;
  outputChars?: number;
  transcriptTotalChars?: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  estimatedCostUsd?: number;
}

export type LedgerRange = "today" | "7d" | "30d";

/** Account-dimension cost rollup exposed by `GET /v1/admin/usage/cost`. */
export interface LedgerCostAccountRow {
  account: string;
  costUsd: number;
  requests: number;
  pricedRequests: number;
}

export interface LedgerCostModelRow {
  model: string;
  costUsd: number;
  requests: number;
  pricedRequests: number;
}

export interface LedgerCostBreakdown {
  range: LedgerRange;
  byAccount: LedgerCostAccountRow[];
  byModel: LedgerCostModelRow[];
  totals: { costUsd: number; requests: number };
}

/**
 * One-shot backfill of `estimatedCostUsd` for ledger buckets persisted by releases that did not
 * record prices. It runs once per install line, in bounded asynchronous batches, and is scheduled
 * for removal three releases after 0.1.42 — hence the sunset version below.
 */
export const COST_BACKFILL_SUNSET_VERSION = "0.1.45";
export const COST_BACKFILL_BATCH_SIZE = 1000;
export const COST_BACKFILL_BATCH_CONCURRENCY = 100;
export const COST_BACKFILL_IDLE_MS = 10_000;
export const COST_BACKFILL_INITIAL_DELAY_MS = 30_000;

/** Persisted marker proving the one-shot backfill already ran on this ledger. */
export interface LedgerCostBackfillState {
  version: string;
  completedAt: number;
  processed: number;
}

export type CostBackfillPhase = "idle" | "scheduled" | "running" | "done" | "disabled";

export interface CostBackfillStatus {
  phase: CostBackfillPhase;
  /** Buckets that still carry no price (unpriced models stay pending forever). */
  pending: number;
  processed: number;
  batches: number;
}

export interface CostBackfillOptions {
  /** Running release version; equal to or above the sunset version disables the job. */
  version: string;
  batchSize?: number;
  batchConcurrency?: number;
  idleMs?: number;
  initialDelayMs?: number;
  now?: () => number;
  onProgress?: (status: CostBackfillStatus) => void;
}

/** `true` when `a` is the same as or newer than `b` for dotted numeric versions. */
export function versionAtLeast(a: string, b: string): boolean {
  const parse = (v: string): number[] => v.trim().split(/[.+-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const left = x[i] ?? 0;
    const right = y[i] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

const HOUR = 3_600_000;
const RETENTION_HOURS = 24 * 30;
const MAX_BUCKETS = 15_000;
const FLUSH_DEBOUNCE_MS = 60_000;
const RECENT_LIMIT = 100;
const UNKNOWN = "-";

const zero = (): LedgerCounters => ({ requests: 0, errors: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, estimatedCostUsd: 0, pricedRequests: 0 });
const add = (t: LedgerCounters, r: LedgerCounters): void => {
  t.requests += r.requests;
  t.errors += r.errors;
  t.inputTokens += r.inputTokens;
  t.cacheReadTokens += r.cacheReadTokens;
  t.outputTokens += r.outputTokens;
  t.estimatedCostUsd += r.estimatedCostUsd;
  t.pricedRequests += r.pricedRequests;
};
const totalTokens = (c: LedgerCounters): number => c.inputTokens + c.cacheReadTokens + c.outputTokens;
const UNKNOWN_ACCOUNT = "unknown";
const roundCostUsd = (usd: number): number => Math.round(usd * 1e6) / 1e6;

export class UsageLedger {
  private buckets = new Map<string, Bucket>();
  private recent: LedgerRecord[] = [];
  private dirtyVersion = 0;
  private flushedVersion = 0;
  private timer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private writeEpoch = 0;
  private tmpSeq = 0;
  private asyncFlushInFlight = false;
  private costBackfill: LedgerCostBackfillState | null = null;
  private backfillStatus: CostBackfillStatus = { phase: "idle", pending: 0, processed: 0, batches: 0 };
  private backfillTimer: NodeJS.Timeout | null = null;
  private backfillCancelled = false;

  constructor(
    private readonly filePath: string | undefined,
    private readonly recordIp = true
  ) {
    this.load();
  }

  record(r: LedgerRecord): void {
    const rawRoutedModel = r.routedModel ? String(r.routedModel).trim() : undefined;
    const routedModel = rawRoutedModel ? rawRoutedModel.replace(/^us\.anthropic\./, "") : undefined;
    const pricingModel = pricingModelId(r.pricingModel || rawRoutedModel || routedModel || r.model);
    const estimatedCostUsd = estimateUsageCostUsd(pricingModel, r);
    const toolBridge = r.toolBridge === "native_outpost" || r.toolBridge === "xml" ? r.toolBridge : undefined;
    const preloadMs =
      typeof r.preloadMs === "number" && Number.isFinite(r.preloadMs) && r.preloadMs >= 0 ? r.preloadMs : undefined;
    const { toolBridge: _tb, preloadMs: _pm, ...rest } = r;
    const rec: LedgerRecord = {
      ...rest,
      model: r.model || UNKNOWN,
      ...(r.routingTier ? { routingTier: r.routingTier } : {}),
      ...(routedModel ? { routedModel } : {}),
      ...(pricingModel ? { pricingModel } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      ...(toolBridge ? { toolBridge } : {}),
      ...(preloadMs !== undefined ? { preloadMs } : {}),
      key: r.key || UNKNOWN,
      ip: this.recordIp ? r.ip || UNKNOWN : UNKNOWN,
      account: r.account || UNKNOWN
    };
    this.recent.unshift(rec);
    if (this.recent.length > RECENT_LIMIT) this.recent.length = RECENT_LIMIT;

    const hour = Math.floor(rec.at / HOUR);
    const id = `${hour}|${rec.model}|${rec.routingTier || ""}|${routedModel || ""}|${pricingModel || ""}|${rec.key}|${rec.ip}|${rec.account}`;
    let b = this.buckets.get(id);
    if (!b) {
      b = {
        hour,
        model: rec.model,
        ...(rec.routingTier ? { routingTier: rec.routingTier } : {}),
        ...(routedModel ? { routedModel } : {}),
        ...(pricingModel ? { pricingModel } : {}),
        key: rec.key,
        ip: rec.ip,
        account: rec.account,
        ...zero()
      };
      this.buckets.set(id, b);
      if (this.buckets.size > MAX_BUCKETS) this.prune(hour);
    }
    b.requests += 1;
    if (!rec.ok) b.errors += 1;
    b.inputTokens += rec.inputTokens;
    b.cacheReadTokens += rec.cacheReadTokens;
    b.outputTokens += rec.outputTokens;
    if (rec.cacheWriteTokens) b.cacheWriteTokens = (b.cacheWriteTokens || 0) + rec.cacheWriteTokens;
    if (estimatedCostUsd !== undefined && rec.inputTokens + rec.cacheReadTokens + rec.outputTokens > 0) {
      b.estimatedCostUsd += estimatedCostUsd;
      b.pricedRequests += 1;
    }
    this.markDirty();
  }

  overview(range: LedgerRange, now = Date.now()) {
    const { since, nowHour, bucketHours } = this.windowFor(range, now);

    const totals = zero();
    const byModel = new Map<string, LedgerCounters>();
    const byRoutingTier = new Map<string, LedgerCounters>();
    const byRoutedModel = new Map<string, LedgerCounters>();
    const byKey = new Map<string, LedgerCounters>();
    const byIp = new Map<string, LedgerCounters>();
    const byAccount = new Map<string, LedgerCounters>();
    const trend = new Map<number, LedgerCounters>();
    const bump = (m: Map<string | number, LedgerCounters>, k: string | number, b: Bucket) => {
      let c = m.get(k);
      if (!c) m.set(k, (c = zero()));
      add(c, b);
    };

    for (const b of this.buckets.values()) {
      if (b.hour < since || b.hour > nowHour) continue;
      add(totals, b);
      bump(byModel, b.model, b);
      if (b.routingTier) bump(byRoutingTier, b.routingTier, b);
      if (b.routedModel) bump(byRoutedModel, b.routedModel, b);
      bump(byKey, b.key, b);
      bump(byIp, b.ip, b);
      bump(byAccount, b.account, b);
      bump(trend, since + Math.floor((b.hour - since) / bucketHours) * bucketHours, b);
    }

    const rank = (m: Map<string | number, LedgerCounters>, limit: number) =>
      [...m.entries()]
        .map(([name, c]) => ({ name: String(name), ...c, totalTokens: totalTokens(c) }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)
        .slice(0, limit);

    const points: Array<{ t: number } & LedgerCounters> = [];
    for (let h = since; h <= nowHour; h += bucketHours) {
      points.push({ t: h * HOUR, ...(trend.get(h) ?? zero()) });
    }

    const promptTokens = totals.inputTokens + totals.cacheReadTokens;
    return {
      range,
      since: since * HOUR,
      bucketHours,
      totals: {
        ...totals,
        totalTokens: totalTokens(totals),
        cacheHitRatePercent: promptTokens > 0 ? Number(((totals.cacheReadTokens / promptTokens) * 100).toFixed(1)) : 0
      },
      byModel: rank(byModel, 8).map((row) => ({ ...row, costUsd: roundCostUsd(row.estimatedCostUsd) })),
      byRoutingTier: rank(byRoutingTier, 10),
      byRoutedModel: rank(byRoutedModel, 10),
      byKey: rank(byKey, 8),
      byIp: rank(byIp, 10),
      byAccount: rank(byAccount, 8).map((row) => ({ ...row, costUsd: roundCostUsd(row.estimatedCostUsd) })),
      trend: points,
      recent: this.recent.slice(0, RECENT_LIMIT)
    };
  }

  /**
   * Account/model cost rollup for the console's spend view. Buckets already persist
   * `estimatedCostUsd`, so a reload rebuilds this view without any extra state.
   * Ledger rows without a resolved upstream account fold into `unknown`.
   */
  costBreakdown(range: LedgerRange, now = Date.now()): LedgerCostBreakdown {
    const { since, nowHour } = this.windowFor(range, now);
    interface CostRow { costUsd: number; requests: number; pricedRequests: number; }
    const byAccount = new Map<string, CostRow>();
    const byModel = new Map<string, CostRow>();
    let totalCostUsd = 0;
    let totalRequests = 0;
    const bump = (m: Map<string, CostRow>, key: string, b: Bucket): void => {
      let c = m.get(key);
      if (!c) m.set(key, (c = { costUsd: 0, requests: 0, pricedRequests: 0 }));
      c.costUsd += b.estimatedCostUsd;
      c.requests += b.requests;
      c.pricedRequests += b.pricedRequests;
    };

    for (const b of this.buckets.values()) {
      if (b.hour < since || b.hour > nowHour) continue;
      totalCostUsd += b.estimatedCostUsd;
      totalRequests += b.requests;
      const account = typeof b.account === "string" ? b.account.trim() : "";
      bump(byAccount, account && account !== UNKNOWN ? account : UNKNOWN_ACCOUNT, b);
      bump(byModel, b.model, b);
    }

    return {
      range,
      byAccount: [...byAccount.entries()]
        .map(([account, c]) => ({
          account,
          costUsd: roundCostUsd(c.costUsd),
          requests: c.requests,
          pricedRequests: c.pricedRequests
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests),
      byModel: [...byModel.entries()]
        .map(([model, c]) => ({
          model,
          costUsd: roundCostUsd(c.costUsd),
          requests: c.requests,
          pricedRequests: c.pricedRequests
        }))
        .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests),
      totals: { costUsd: roundCostUsd(totalCostUsd), requests: totalRequests }
    };
  }

  /** Buckets (and recent rows) that still show no price even though they carry token counts. */
  pendingCostBackfillCount(): number {
    let pending = 0;
    for (const b of this.buckets.values()) if (this.needsCostBackfill(b)) pending += 1;
    for (const r of this.recent) {
      if (!Number.isFinite(r.estimatedCostUsd) && r.inputTokens + r.cacheReadTokens + (r.cacheWriteTokens || 0) + r.outputTokens > 0) {
        pending += 1;
      }
    }
    return pending;
  }

  costBackfillStatus(): CostBackfillStatus {
    return { ...this.backfillStatus, pending: this.pendingCostBackfillCount() };
  }

  /**
   * Schedules the one-shot legacy cost backfill. Returns immediately: the work happens in bounded
   * batches so request handling is never blocked. No-op when the ledger already ran it, when the
   * running release is at or past the sunset version, or when nothing is missing.
   */
  startCostBackfill(opts: CostBackfillOptions): CostBackfillStatus {
    const finished = (): CostBackfillStatus => ({ ...this.backfillStatus, pending: this.pendingCostBackfillCount() });
    if (this.backfillTimer || this.backfillStatus.phase === "running" || this.backfillStatus.phase === "done") return finished();
    if (versionAtLeast(opts.version, COST_BACKFILL_SUNSET_VERSION)) {
      this.backfillStatus = { phase: "disabled", pending: 0, processed: 0, batches: 0 };
      return finished();
    }
    if (this.costBackfill) {
      this.backfillStatus = { phase: "done", pending: 0, processed: this.costBackfill.processed, batches: 0 };
      return finished();
    }
    const pending = this.pendingCostBackfillCount();
    if (pending === 0) {
      this.costBackfill = { version: opts.version, completedAt: (opts.now ?? Date.now)(), processed: 0 };
      this.backfillStatus = { phase: "done", pending: 0, processed: 0, batches: 0 };
      this.markDirty();
      return finished();
    }
    this.backfillStatus = { phase: "scheduled", pending, processed: 0, batches: 0 };
    const delay = Math.max(0, opts.initialDelayMs ?? COST_BACKFILL_INITIAL_DELAY_MS);
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      void this.runCostBackfill(opts).catch(() => { });
    }, delay);
    this.backfillTimer.unref?.();
    return finished();
  }

  /** Stops a scheduled or running backfill (used on shutdown and by tests). */
  stopCostBackfill(): void {
    this.backfillCancelled = true;
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  /** Runs the backfill to completion. Exposed separately so tests can await it without timers. */
  async runCostBackfill(opts: CostBackfillOptions): Promise<CostBackfillStatus> {
    if (this.backfillCancelled) return this.costBackfillStatus();
    if (this.costBackfill) {
      this.backfillStatus = { phase: "done", pending: 0, processed: this.costBackfill.processed, batches: 0 };
      return this.costBackfillStatus();
    }
    const batchSize = Math.max(1, Math.floor(opts.batchSize ?? COST_BACKFILL_BATCH_SIZE));
    const chunk = Math.max(1, Math.floor(opts.batchConcurrency ?? COST_BACKFILL_BATCH_CONCURRENCY));
    const idleMs = Math.max(0, Math.floor(opts.idleMs ?? COST_BACKFILL_IDLE_MS));
    const snapshot = [...this.buckets.values()];
    let processed = 0;
    let batches = 0;
    this.backfillStatus = { phase: "running", pending: this.pendingCostBackfillCount(), processed, batches };
    for (const record of this.recent) {
      if (Number.isFinite(record.estimatedCostUsd)) continue;
      const usd = estimateUsageCostUsd(pricingModelId(record.pricingModel || record.routedModel || record.model), record);
      if (usd !== undefined) {
        record.estimatedCostUsd = usd;
        processed += 1;
      }
    }
    for (let offset = 0; offset < snapshot.length; offset += batchSize) {
      if (this.backfillCancelled) break;
      const batch = snapshot.slice(offset, offset + batchSize);
      for (let i = 0; i < batch.length; i += chunk) {
        for (const bucket of batch.slice(i, i + chunk)) {
          if (this.fillBucketCost(bucket)) processed += 1;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      batches += 1;
      this.backfillStatus = { phase: "running", pending: this.pendingCostBackfillCount(), processed, batches };
      opts.onProgress?.(this.costBackfillStatus());
      if (processed > 0) this.markDirty();
      const more = offset + batchSize < snapshot.length;
      if (more && idleMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, idleMs);
          timer.unref?.();
        });
      }
    }
    if (this.backfillCancelled) return this.costBackfillStatus();
    this.costBackfill = { version: opts.version, completedAt: (opts.now ?? Date.now)(), processed };
    this.backfillStatus = { phase: "done", pending: this.pendingCostBackfillCount(), processed, batches };
    this.markDirty();
    await this.flushAsync();
    return this.costBackfillStatus();
  }

  private needsCostBackfill(b: Bucket): boolean {
    if (b.pricedRequests > 0) return false;
    if (!(b.requests > 0)) return false;
    return b.inputTokens + b.cacheReadTokens + b.outputTokens + (b.cacheWriteTokens || 0) > 0;
  }

  /** Prices one bucket in place; returns true when it produced an amount. */
  private fillBucketCost(b: Bucket): boolean {
    if (b.pricedRequests > 0) return false;
    const model = pricingModelId(b.pricingModel || b.routedModel || b.model);
    const usd = estimateUsageCostUsd(model, {
      inputTokens: b.inputTokens,
      cacheReadTokens: b.cacheReadTokens,
      cacheWriteTokens: b.cacheWriteTokens,
      outputTokens: b.outputTokens
    });
    if (usd === undefined) return false;
    b.estimatedCostUsd = Number.isFinite(b.estimatedCostUsd) ? b.estimatedCostUsd + usd : usd;
    b.pricedRequests = b.requests;
    return true;
  }

  private windowFor(range: LedgerRange, now: number): { since: number; nowHour: number; bucketHours: number } {
    const nowHour = Math.floor(now / HOUR);
    if (range === "today") {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return { since: Math.floor(d.getTime() / HOUR), nowHour, bucketHours: 1 };
    }
    if (range === "7d") return { since: nowHour - 24 * 7 + 1, nowHour, bucketHours: 6 };
    return { since: nowHour - 24 * 30 + 1, nowHour, bucketHours: 24 };
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.flushedVersion >= this.dirtyVersion || !this.filePath) return;
    const filePath = this.filePath;
    const syncEpoch = ++this.writeEpoch;
    const targetVersion = this.dirtyVersion;
    const payload = JSON.stringify({
      v: 1,
      buckets: [...this.buckets.values()],
      recent: this.recent.slice(0, 30),
      ...(this.costBackfill ? { costBackfill: this.costBackfill } : {})
    });
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${++this.tmpSeq}.tmp`;
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, filePath);
      this.flushedVersion = Math.max(this.flushedVersion, targetVersion);
      if (this.asyncFlushInFlight) {
        this.writeChain = this.writeChain
          .then(async () => {
            if (syncEpoch !== this.writeEpoch) return;
            this.asyncFlushInFlight = true;
            const reconcileTmp = `${filePath}.${process.pid}.${++this.tmpSeq}.reconcile.tmp`;
            try {
              await writeFile(reconcileTmp, payload, { mode: 0o600 });
              if (syncEpoch !== this.writeEpoch) {
                await unlink(reconcileTmp).catch(() => { });
                return;
              }
              await rename(reconcileTmp, filePath);
            } catch {
              await unlink(reconcileTmp).catch(() => { });
            } finally {
              this.asyncFlushInFlight = false;
            }
          })
          .catch(() => { });
      }
    } catch {
      // Keep dirtyVersion > flushedVersion so next flush retries cleanly
    }
  }

  async flushAsync(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.flushedVersion < this.dirtyVersion && this.filePath) {
      this.enqueueAsyncFlush();
    }
    await this.writeChain;
  }

  private enqueueAsyncFlush(): void {
    if (this.flushedVersion >= this.dirtyVersion || !this.filePath) return;
    const filePath = this.filePath;
    const epoch = ++this.writeEpoch;
    const targetVersion = this.dirtyVersion;
    const payload = JSON.stringify({
      v: 1,
      buckets: [...this.buckets.values()],
      recent: this.recent.slice(0, 30),
      ...(this.costBackfill ? { costBackfill: this.costBackfill } : {})
    });
    this.writeChain = this.writeChain
      .then(async () => {
        if (epoch !== this.writeEpoch) return;
        this.asyncFlushInFlight = true;
        const tmp = `${filePath}.${process.pid}.${++this.tmpSeq}.tmp`;
        try {
          await mkdir(path.dirname(filePath), { recursive: true });
          await writeFile(tmp, payload, { mode: 0o600 });
          if (epoch !== this.writeEpoch) {
            await unlink(tmp).catch(() => { });
            return;
          }
          await rename(tmp, filePath);
          this.flushedVersion = Math.max(this.flushedVersion, targetVersion);
        } catch {
          await unlink(tmp).catch(() => { });
        } finally {
          this.asyncFlushInFlight = false;
        }
      })
      .catch(() => { });
  }

  private markDirty(): void {
    this.dirtyVersion += 1;
    if (this.timer || !this.filePath) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.enqueueAsyncFlush();
    }, FLUSH_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private prune(nowHour: number): void {
    const cutoff = nowHour - RETENTION_HOURS;
    for (const [id, b] of this.buckets) if (b.hour < cutoff) this.buckets.delete(id);
    if (this.buckets.size <= MAX_BUCKETS) return;
    // Evict a 10% headroom batch so reaching MAX_BUCKETS does not trigger an O(N log N) sort on every insert.
    const targetSize = Math.floor(MAX_BUCKETS * 0.9);
    const toRemove = Math.max(1, this.buckets.size - targetSize);
    const sorted = [...this.buckets.entries()].sort((a, b) => a[1].hour - b[1].hour);
    for (const [id] of sorted.slice(0, toRemove)) this.buckets.delete(id);
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const data = JSON.parse(readFileSync(this.filePath, "utf8")) as {
        buckets?: Bucket[];
        recent?: LedgerRecord[];
        costBackfill?: LedgerCostBackfillState;
      };
      if (data.costBackfill && Number.isFinite(data.costBackfill.completedAt)) {
        this.costBackfill = {
          version: String(data.costBackfill.version || ""),
          completedAt: Number(data.costBackfill.completedAt),
          processed: Number.isFinite(data.costBackfill.processed) ? Number(data.costBackfill.processed) : 0
        };
      }
      const cutoff = Math.floor(Date.now() / HOUR) - RETENTION_HOURS;
      let scrubbedIpOnLoad = false;
      for (const b of data.buckets ?? []) {
        const rawIp = b.ip || UNKNOWN;
        if (!this.recordIp && rawIp !== UNKNOWN) scrubbedIpOnLoad = true;
        if (typeof b.hour !== "number" || b.hour < cutoff) continue;
        const ip = this.recordIp ? rawIp : UNKNOWN;
        const normalized: Bucket = {
          ...zero(),
          ...b,
          ip,
          requests: Number.isFinite(b.requests) ? b.requests : 0,
          errors: Number.isFinite(b.errors) ? b.errors : 0,
          inputTokens: Number.isFinite(b.inputTokens) ? b.inputTokens : 0,
          cacheReadTokens: Number.isFinite(b.cacheReadTokens) ? b.cacheReadTokens : 0,
          outputTokens: Number.isFinite(b.outputTokens) ? b.outputTokens : 0,
          estimatedCostUsd: Number.isFinite(b.estimatedCostUsd) ? b.estimatedCostUsd : 0,
          pricedRequests: Number.isFinite(b.pricedRequests) ? b.pricedRequests : 0,
          ...(Number.isFinite(b.cacheWriteTokens) && (b.cacheWriteTokens as number) > 0
            ? { cacheWriteTokens: b.cacheWriteTokens as number }
            : {}),
        };
        const key = `${b.hour}|${b.model}|${b.routingTier || ""}|${b.routedModel || ""}|${b.pricingModel || ""}|${b.key}|${ip}|${b.account}`;
        const existing = this.buckets.get(key);
        if (existing) {
          add(existing, normalized);
        } else {
          this.buckets.set(key, normalized);
        }
      }
      this.recent = (data.recent ?? []).slice(0, RECENT_LIMIT).map((r) => {
        const rawIp = r.ip || UNKNOWN;
        if (!this.recordIp && rawIp !== UNKNOWN) scrubbedIpOnLoad = true;
        const pricingModel = pricingModelId(r.pricingModel || r.routedModel || r.model);
        const toolBridge = r.toolBridge === "native_outpost" || r.toolBridge === "xml" ? r.toolBridge : undefined;
        const preloadMs =
          typeof r.preloadMs === "number" && Number.isFinite(r.preloadMs) && r.preloadMs >= 0 ? r.preloadMs : undefined;
        const { toolBridge: _tb, preloadMs: _pm, ...rest } = r;
        return {
          ...rest,
          ...(toolBridge ? { toolBridge } : {}),
          ...(preloadMs !== undefined ? { preloadMs } : {}),
          ip: this.recordIp ? rawIp : UNKNOWN,
          ...(pricingModel ? { pricingModel } : {}),
          ...(Number.isFinite(r.estimatedCostUsd) ? { estimatedCostUsd: r.estimatedCostUsd } : {}),
        };
      });
      if (this.buckets.size > MAX_BUCKETS) {
        this.prune(Math.floor(Date.now() / HOUR));
      }
      if (scrubbedIpOnLoad) {
        this.markDirty();
      }
    } catch {
      // A corrupt ledger must never block startup; start empty.
    }
  }
}
