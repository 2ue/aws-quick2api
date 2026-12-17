import type http from "node:http";
import { GatewayError } from "../../core/types.js";
import {
  currentUpstreamModelSnapshot,
  mergeObservationsIntoPayload,
  observeTierModels,
  refreshUpstreamModelCatalog,
  toUpstreamModelPayload,
} from "../../services/upstream-model-catalog.js";
import type { WebAdminContext } from "./route-helpers.js";

/**
 * Admin-only upstream model catalog (`/v1/admin/upstream-models`).
 *
 * `GET` serves the last successful live pull from `<dataDir>/upstream-models.json`, or the builtin
 * snapshot when no pull has succeeded. `POST /refresh` re-probes the upstream with the pool's OAuth
 * credentials and degrades to the builtin snapshot (labelled `source: "builtin"`) on failure.
 *
 * Both handlers are reached only after `requireAdminAuth`, and the payload never carries
 * `wsHost` / `region` / `outpostId` / `slotId`.
 */
export async function tryHandleAdminUpstreamModelRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  if (route === "/v1/admin/upstream-models") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new GatewayError("Method not allowed.", 405, "method_not_allowed");
    }
    const snapshot = currentUpstreamModelSnapshot(ctx.config.dataDir);
    const payload = mergeObservationsIntoPayload(
      toUpstreamModelPayload(snapshot),
      observeTierModels(ctx.traceLogger?.listSummaries?.(300) ?? []),
    );
    ctx.sendJson(res, 200, payload, {
      extraHeaders: { "Cache-Control": "no-store" },
    });
    return true;
  }

  if (route === "/v1/admin/upstream-models/refresh") {
    if (req.method !== "POST") {
      throw new GatewayError("Method not allowed.", 405, "method_not_allowed");
    }
    const result = await refreshUpstreamModelCatalog({
      dataDir: ctx.config.dataDir,
      keyPool: ctx.keyPool,
    });
    if (result.snapshot.source === "builtin") {
      console.warn(
        `[admin] upstream model refresh fell back to the builtin catalog after ${result.attempts} attempt(s): ${result.error ?? "unknown error"}`,
      );
    }
    ctx.sendJson(
      res,
      200,
      mergeObservationsIntoPayload(
        toUpstreamModelPayload(result.snapshot),
        observeTierModels(ctx.traceLogger?.listSummaries?.(300) ?? []),
      ),
      {
        extraHeaders: { "Cache-Control": "no-store" }
      }
    );
    return true;
  }

  return false;
}
