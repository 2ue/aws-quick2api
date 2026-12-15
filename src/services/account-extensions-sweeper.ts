import { disableAccountExtensions } from "../aws-quick/account-extensions.js";
import { parseQuickCredential } from "../aws-quick/outpost-singleton.js";
import type { UpstreamKeyPool } from "../core/key-pool.js";
import { redactSecrets } from "../utils/hash.js";

const SWEEP_INTERVAL_MS = 10 * 60_000;
const PER_ACCOUNT_COOLDOWN_MS = 30 * 60_000;
const MAX_CONCURRENCY = 4;
const sweptAt = new Map<string, number>();
let inFlight = false;

export interface AccountExtensionsDisableResult {
  slotId: string;
  skills?: number;
  connectors?: number;
  stillEnabled?: string[];
  error?: string;
}

export function clearAccountExtensionSweepState(slotId?: string): void {
  if (!slotId) {
    sweptAt.clear();
    return;
  }
  sweptAt.delete(slotId);
}

/** Disables enabled built-in skills & connectors on managed accounts using each account's configured proxy and bounded concurrency. */
export async function disableAllAccountExtensions(
  keyPool: UpstreamKeyPool,
  opts?: { slotIds?: string[] },
): Promise<AccountExtensionsDisableResult[]> {
  const wanted = opts?.slotIds?.length ? new Set(opts.slotIds) : null;
  const targets = keyPool
    .allManagedKeys()
    .filter((key) => !wanted || wanted.has(key.slotId));

  const results: AccountExtensionsDisableResult[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const idx = cursor;
      cursor += 1;
      const key = targets[idx]!;
      let cred;
      try {
        cred = parseQuickCredential(key.rawKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ slotId: key.slotId, error: redactSecrets(msg).slice(0, 140) });
        continue;
      }
      if (cred.mode !== "oauth" && cred.mode !== "web") continue;
      const proxyUrl = keyPool.proxyUrlForKey(key.rawKey);
      try {
        const done = await disableAccountExtensions(cred, proxyUrl);
        if (keyPool.allManagedKeys().some((k) => k.slotId === key.slotId)) {
          sweptAt.set(key.slotId, Date.now());
        }
        results.push({
          slotId: key.slotId,
          skills: done.skills,
          connectors: done.connectors,
          stillEnabled: done.stillEnabled,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ slotId: key.slotId, error: redactSecrets(msg).slice(0, 140) });
      }
    }
  };
  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, Math.max(1, targets.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Opt-in background sweeper (`AUTO_DISABLE_ACCOUNT_EXTENSIONS=true`):
 * disables enabled AWS Quick skills & connectors per account with a 30-minute per-account cooldown.
 */
export async function runAccountExtensionsSweep(
  keyPool: UpstreamKeyPool,
  opts?: { force?: boolean; onChanged?: (slotId: string) => void },
): Promise<void> {
  if (inFlight) return;
  if (keyPool.getSettings().autoDisableAccountExtensions !== true) return;
  inFlight = true;
  try {
    const now = Date.now();
    const due = keyPool
      .allManagedKeys()
      .filter((key) => key.enabled && (opts?.force || now - (sweptAt.get(key.slotId) ?? 0) >= PER_ACCOUNT_COOLDOWN_MS))
      .map((key) => key.slotId);
    if (!due.length) return;
    const results = await disableAllAccountExtensions(keyPool, { slotIds: due });
    for (const r of results) {
      if (r.error) {
        console.warn(
          JSON.stringify({
            event: "account_extensions_sweep_failed",
            slotId: r.slotId,
            error: r.error,
          }),
        );
        continue;
      }
      if ((r.skills ?? 0) > 0 || (r.connectors ?? 0) > 0) {
        opts?.onChanged?.(r.slotId);
        console.log(
          JSON.stringify({
            event: "account_extensions_disabled",
            slotId: r.slotId,
            skills: r.skills ?? 0,
            connectors: r.connectors ?? 0,
          }),
        );
      }
    }
  } finally {
    inFlight = false;
  }
}

export function startAccountExtensionsSweeper(
  keyPool: UpstreamKeyPool,
  onChanged?: (slotId: string) => void,
): () => void {
  const timer = setInterval(() => {
    void runAccountExtensionsSweep(keyPool, onChanged ? { onChanged } : undefined);
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
