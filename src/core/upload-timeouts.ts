export const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
export const MIN_UPLOAD_TIMEOUT_MS = 5_000;
export const MAX_UPLOAD_TIMEOUT_MS = 600_000;

export const DEFAULT_ATTACHMENT_DLP_DEADLINE_MS = 60_000;
export const MIN_ATTACHMENT_DLP_DEADLINE_MS = 5_000;
export const MAX_ATTACHMENT_DLP_DEADLINE_MS = 600_000;

export const DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS = 90_000;
export const DEFAULT_ATTACHMENT_BUILD_OOB_TIMEOUT_MS = 105_000;
export const MIN_ATTACHMENT_BUILD_TIMEOUT_MS = 10_000;
export const MAX_ATTACHMENT_BUILD_TIMEOUT_MS = 900_000;

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizePositiveOverride(override: number | undefined): number | undefined {
  if (typeof override !== "number" || !Number.isFinite(override) || override <= 0) {
    return undefined;
  }
  return Math.trunc(override);
}

export function resolveUploadTimeoutMs(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const explicit = normalizePositiveOverride(override) ?? parsePositiveIntEnv(env.UPLOAD_TIMEOUT_MS);
  if (explicit === undefined) return DEFAULT_UPLOAD_TIMEOUT_MS;
  return clampInt(explicit, MIN_UPLOAD_TIMEOUT_MS, MAX_UPLOAD_TIMEOUT_MS);
}

export function resolveAttachmentDlpDeadlineMs(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const explicit =
    normalizePositiveOverride(override) ?? parsePositiveIntEnv(env.ATTACHMENT_DLP_DEADLINE_MS);
  if (explicit === undefined) return DEFAULT_ATTACHMENT_DLP_DEADLINE_MS;
  return clampInt(explicit, MIN_ATTACHMENT_DLP_DEADLINE_MS, MAX_ATTACHMENT_DLP_DEADLINE_MS);
}

export function parseExplicitAttachmentBuildTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const parsed = parsePositiveIntEnv(env.ATTACHMENT_BUILD_TIMEOUT_MS);
  if (parsed === undefined) return undefined;
  return clampInt(parsed, MIN_ATTACHMENT_BUILD_TIMEOUT_MS, MAX_ATTACHMENT_BUILD_TIMEOUT_MS);
}

export function resolveAttachmentBuildTimeoutMs(
  phaseDefault: number,
  opts?: {
    override?: number;
    uploadTimeoutMs?: number;
    dlpDeadlineMs?: number;
    env?: NodeJS.ProcessEnv;
  },
): number {
  const env = opts?.env ?? process.env;
  const explicit =
    normalizePositiveOverride(opts?.override) ?? parsePositiveIntEnv(env.ATTACHMENT_BUILD_TIMEOUT_MS);
  if (explicit !== undefined) {
    return clampInt(explicit, MIN_ATTACHMENT_BUILD_TIMEOUT_MS, MAX_ATTACHMENT_BUILD_TIMEOUT_MS);
  }
  const uploadMs = resolveUploadTimeoutMs(opts?.uploadTimeoutMs, env);
  const dlpMs = resolveAttachmentDlpDeadlineMs(opts?.dlpDeadlineMs, env);
  const safePhaseDefault =
    typeof phaseDefault === "number" && Number.isFinite(phaseDefault) && phaseDefault > 0
      ? Math.trunc(phaseDefault)
      : DEFAULT_ATTACHMENT_BUILD_FILE_TIMEOUT_MS;
  return clampInt(
    Math.max(safePhaseDefault, uploadMs + 15_000, dlpMs + 15_000),
    MIN_ATTACHMENT_BUILD_TIMEOUT_MS,
    MAX_ATTACHMENT_BUILD_TIMEOUT_MS,
  );
}

/**
 * Creates a timeout-bounded AbortSignal linked to an optional `parentSignal` with explicit `cleanup()`.
 * Unlike `AbortSignal.timeout()`, calling `cleanup()` clears the underlying timer and detaches the
 * parent abort listener immediately upon completion so no 90s-105s libuv timers linger on the heap.
 */
export function createUploadTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  const safeTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? Math.trunc(timeoutMs)
      : DEFAULT_UPLOAD_TIMEOUT_MS;

  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  const onParentAbort = (): void => {
    cleanup();
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  timer = setTimeout(() => {
    cleanup();
    const timeoutErr = new Error("The operation was aborted due to timeout");
    timeoutErr.name = "TimeoutError";
    controller.abort(timeoutErr);
  }, safeTimeoutMs);

  return { signal: controller.signal, cleanup };
}
