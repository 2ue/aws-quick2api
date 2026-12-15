import type http from "node:http";
import { readAccountExtensions, type AccountExtensionsSnapshot } from "../../aws-quick/account-extensions.js";
import { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import { disableAllAccountExtensions } from "../../services/account-extensions-sweeper.js";
import { redactSecrets } from "../../utils/hash.js";
import type { WebAdminContext } from "./route-helpers.js";

const CACHE_TTL_MS = 5 * 60_000;
const MAX_READ_CONCURRENCY = 4;
const cache = new Map<string, { at: number; snapshot: AccountExtensionsSnapshot }>();

export function clearAccountExtensionsCache(slotId?: string): void {
  if (!slotId) {
    cache.clear();
    return;
  }
  cache.delete(slotId);
}

export async function tryHandleAdminAccountExtensionRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { keyPool, readJsonBody, sendJson } = ctx;

  if (route === "/v1/admin/account-extensions" && req.method === "GET") {
    const keys = keyPool.allManagedKeys();
    const accounts: Record<string, AccountExtensionsSnapshot | { error: string }> = {};
    let cursor = 0;
    const worker = async () => {
      while (cursor < keys.length) {
        const idx = cursor;
        cursor += 1;
        const key = keys[idx]!;
        const cached = cache.get(key.slotId);
        if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
          accounts[key.slotId] = cached.snapshot;
          continue;
        }
        try {
          const cred = parseQuickCredential(key.rawKey);
          if (cred.mode !== "oauth" && cred.mode !== "web") continue;
          const proxyUrl = keyPool.proxyUrlForKey(key.rawKey);
          const snapshot = await readAccountExtensions(cred, proxyUrl);
          cache.set(key.slotId, { at: Date.now(), snapshot });
          accounts[key.slotId] = snapshot;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          accounts[key.slotId] = { error: redactSecrets(msg).slice(0, 140) };
        }
      }
    };
    const workers = Array.from({ length: Math.min(MAX_READ_CONCURRENCY, Math.max(1, keys.length)) }, () => worker());
    await Promise.all(workers);
    sendJson(res, 200, { object: "gateway.account_extensions", accounts });
    return true;
  }

  if (route === "/v1/admin/account-extensions/disable" && req.method === "POST") {
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    if (!isRecord(body)) {
      throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    }
    let slotIds: string[] | undefined;
    if (body.slotIds !== undefined) {
      if (!Array.isArray(body.slotIds)) {
        throw new GatewayError("`slotIds` must be an array of slot id strings.", 400, "invalid_request_error");
      }
      const parsed = body.slotIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => keyPool.resolveSlotId(v.trim()));
      if (parsed.length === 0) {
        throw new GatewayError("`slotIds` must contain at least one valid slot id.", 400, "invalid_request_error");
      }
      slotIds = [...new Set(parsed)];
    }
    const results = await disableAllAccountExtensions(keyPool, slotIds ? { slotIds } : undefined);
    if (slotIds) {
      for (const id of slotIds) cache.delete(id);
    } else {
      cache.clear();
    }
    const succeeded = results.filter((r) => !r.error);
    sendJson(res, 200, {
      object: "gateway.account_extensions_disabled",
      accounts: results,
      disabledSkills: succeeded.reduce((sum, r) => sum + (r.skills ?? 0), 0),
      disabledConnectors: succeeded.reduce((sum, r) => sum + (r.connectors ?? 0), 0),
      failed: results.filter((r) => r.error).length,
      stillEnabled: results
        .filter((r) => (r.stillEnabled ?? []).length > 0)
        .map((r) => ({ slotId: r.slotId, connectors: r.stillEnabled })),
    });
    return true;
  }

  return false;
}
