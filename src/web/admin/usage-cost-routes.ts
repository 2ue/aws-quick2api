import type http from "node:http";
import type { LedgerRange } from "../../services/usage-ledger.js";
import type { WebAdminContext } from "./route-helpers.js";

/**
 * Spend view for the console: cost aggregated by upstream account and by requested model.
 * Reads the persisted usage ledger, so the numbers survive restarts without extra state.
 */
export async function tryHandleAdminUsageCostRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext
): Promise<boolean> {
  if (route !== "/v1/admin/usage/cost" || req.method !== "GET") return false;
  const raw = new URL(req.url || "/", "http://localhost").searchParams.get("range");
  const range: LedgerRange = raw === "7d" || raw === "30d" ? raw : "today";
  ctx.sendJson(res, 200, ctx.usageLedger.costBreakdown(range));
  return true;
}
