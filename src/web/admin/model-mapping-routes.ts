import type http from "node:http";
import { modelMappingDefaultsEnabled, resolveModelMappingsFilePath } from "../../core/config.js";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import {
  DEFAULT_MODEL_MAPPINGS,
  getModelMappingStore,
  installModelMappingStore,
} from "../../services/model-mapping-store.js";
import type { WebAdminContext } from "./route-helpers.js";

/**
 * Model-mapping console API:
 *   GET  /v1/admin/model-mappings -> { mappings: [{ external, target, noCache, enabled }], updatedAt }
 *   POST /v1/admin/model-mappings <- { mappings: [...] } -> replaces the complete table
 *   POST /v1/admin/model-mappings <- { action: "reset" } -> restores the initial seed
 *
 * POST replaces the whole table, persists it to `<dataDir>/model-mappings.json` and hot
 * swaps the router table, so no restart is required.
 */
export async function tryHandleAdminModelMappingRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  if (route !== "/v1/admin/model-mappings") return false;
  const { config, readJsonBody, sendJson } = ctx;

  const store = getModelMappingStore(resolveModelMappingsFilePath(config.dataDir), {
    defaults: modelMappingDefaultsEnabled(process.env) ? DEFAULT_MODEL_MAPPINGS : [],
  });
  installModelMappingStore(store);

  if (req.method === "GET") {
    sendJson(res, 200, store.view());
    return true;
  }

  if (req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    if (body.action === "reset") {
      sendJson(res, 200, store.reset());
      return true;
    }
    sendJson(res, 200, store.replace(body.mappings));
    return true;
  }

  return false;
}
