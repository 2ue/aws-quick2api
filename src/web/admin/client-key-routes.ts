import type http from "node:http";
import { GatewayError } from "../../core/types.js";
import { isRecord } from "../../protocols/common.js";
import { resolveAdminLang } from "../admin-i18n.js";
import type { WebAdminContext } from "./route-helpers.js";

export async function tryHandleAdminClientKeyRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  ctx: WebAdminContext,
): Promise<boolean> {
  const { config, keyPool, clientKeys, readJsonBody, sendJson } = ctx;

  // 7.5 Account Groups (Issue #9: single-instance pool isolation)
  if (route === "/v1/admin/groups" && req.method === "GET") {
    sendJson(res, 200, { ok: true, groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()) });
    return true;
  }

  if (route === "/v1/admin/groups" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body) || typeof body.name !== "string") {
      throw new GatewayError("`name` string required.", 400, "invalid_request_error");
    }
    const name = keyPool.createGroup(body.name);
    sendJson(res, 200, {
      ok: true,
      name,
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  const adminGroupMatch = /^\/v1\/admin\/groups\/([^/]+)$/.exec(route);
  if (adminGroupMatch) {
    let rawGroupName: string;
    try {
      rawGroupName = decodeURIComponent(adminGroupMatch[1]!);
    } catch {
      throw new GatewayError("Invalid URL-encoded group name.", 400, "invalid_account_group");
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body) || typeof body.name !== "string") {
        throw new GatewayError("`name` string required.", 400, "invalid_request_error");
      }
      const boundGroups = new Set(clientKeys.countByAccountGroup().keys());
      const renamed = keyPool.renameGroup(rawGroupName, body.name, boundGroups);
      let updatedKeys = 0;
      try {
        updatedKeys = clientKeys.renameAccountGroup(renamed.oldName, renamed.newName);
      } catch (err) {
        if (renamed.oldName !== renamed.newName) {
          try {
            keyPool.renameGroup(renamed.newName, renamed.oldName);
          } catch {
            // Best-effort rollback if pool state cannot be reverted
          }
        }
        throw err;
      }
      sendJson(res, 200, {
        ok: true,
        ...renamed,
        updatedKeys,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
        clientKeys: clientKeys.listKeys(),
      });
      return true;
    }
    if (req.method === "DELETE") {
      const deleted = keyPool.deleteGroup(rawGroupName);
      sendJson(res, 200, {
        ok: true,
        ...deleted,
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
        keyPool: keyPool.statusSnapshot(),
      });
      return true;
    }
  }

  // 8. Client Gateway Sub-Keys
  if (route === "/v1/admin/client-keys" && req.method === "GET") {
    sendJson(res, 200, {
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  if (route === "/v1/admin/client-keys" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const lang = resolveAdminLang(req);
    const { view, rawToken } = clientKeys.createKey({
      name: typeof body.name === "string" ? body.name : (lang === "zh" ? "新建子密钥" : "New Sub-Key"),
      customToken: typeof body.customToken === "string" ? body.customToken : undefined,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      allowAllModels: typeof body.allowAllModels === "boolean" ? body.allowAllModels : true,
      allowedModels: Array.isArray(body.allowedModels)
        ? body.allowedModels.filter((x): x is string => typeof x === "string")
        : [],
      accountGroup:
        body.accountGroup === null
          ? null
          : typeof body.accountGroup === "string"
            ? body.accountGroup
            : undefined,
      maxRequests: body.maxRequests,
      maxConcurrent: body.maxConcurrent,
      perIpMaxConcurrent: body.perIpMaxConcurrent,
      expiresAt: body.expiresAt
    });
    if (view.accountGroup) {
      keyPool.createGroup(view.accountGroup);
    }
    sendJson(res, 200, {
      ok: true,
      key: view,
      rawToken,
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  if (route === "/v1/admin/client-keys/purge-expired" && req.method === "POST") {
    const { purgedCount, remainingCount } = clientKeys.purgeExpiredKeys();
    sendJson(res, 200, {
      ok: true,
      purgedCount,
      remainingCount,
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  if (route === "/v1/admin/client-keys/batch" && req.method === "POST") {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (action !== "enable" && action !== "disable" && action !== "delete") {
      throw new GatewayError("`action` must be 'enable', 'disable', or 'delete'.", 400, "invalid_request_error");
    }
    if (!Array.isArray(body.ids)) {
      throw new GatewayError("`ids` string array required.", 400, "invalid_request_error");
    }
    const ids = [...new Set(body.ids.filter((x): x is string => typeof x === "string" && /^gk_[a-f0-9]+$/.test(x)))];
    if (ids.length === 0) {
      throw new GatewayError("At least one valid gateway key id is required.", 400, "invalid_request_error");
    }
    if (ids.length > 10_000) {
      throw new GatewayError("Too many key ids in a single batch (max 10,000).", 400, "invalid_request_error");
    }
    let affectedCount = 0;
    let envDeletedCount = 0;
    if (action === "enable" || action === "disable") {
      affectedCount = clientKeys.batchSetEnabled(ids, action === "enable").updatedCount;
    } else {
      const resDel = clientKeys.batchDeleteKeys(ids);
      affectedCount = resDel.deletedCount;
      envDeletedCount = resDel.envDeletedCount;
    }
    sendJson(res, 200, {
      ok: true,
      action,
      affectedCount,
      envDeletedCount,
      clientKeys: clientKeys.listKeys(),
      groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
    });
    return true;
  }

  const clientKeyRevealMatch = /^\/v1\/admin\/client-keys\/(gk_[a-f0-9]+)\/reveal$/.exec(route);
  if (clientKeyRevealMatch && req.method === "GET") {
    const token = clientKeys.revealKeyToken(clientKeyRevealMatch[1]!);
    sendJson(res, 200, { ok: true, token });
    return true;
  }

  const clientKeyMatch = /^\/v1\/admin\/client-keys\/(gk_[a-f0-9]+)$/.exec(route);
  if (clientKeyMatch) {
    const keyId = clientKeyMatch[1]!;
    if (req.method === "DELETE") {
      const { source } = clientKeys.deleteKey(keyId);
      sendJson(res, 200, {
        ok: true,
        source,
        clientKeys: clientKeys.listKeys(),
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      });
      return true;
    }
    if (req.method === "PATCH") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (!isRecord(body)) throw new GatewayError("JSON object expected.", 400, "invalid_request_error");
      const prevGroup = clientKeys.listKeys().find((k) => k.id === keyId)?.accountGroup ?? null;
      const updated = clientKeys.updateKey(keyId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.allowAllModels === "boolean" ? { allowAllModels: body.allowAllModels } : {}),
        ...(Array.isArray(body.allowedModels)
          ? { allowedModels: body.allowedModels.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(body.accountGroup === null || typeof body.accountGroup === "string"
          ? { accountGroup: body.accountGroup }
          : {}),
        ...(body.maxRequests !== undefined ? { maxRequests: body.maxRequests } : {}),
        ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
        ...(body.perIpMaxConcurrent !== undefined ? { perIpMaxConcurrent: body.perIpMaxConcurrent } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
        ...(body.resetRequests === true ? { resetRequests: true } : {})
      });
      if (typeof body.accountGroup === "string" && updated.accountGroup && updated.accountGroup !== prevGroup) {
        keyPool.createGroup(updated.accountGroup);
      }
      sendJson(res, 200, {
        ok: true,
        key: updated,
        clientKeys: clientKeys.listKeys(),
        groups: keyPool.listGroupSummaries(clientKeys.countByAccountGroup()),
      });
      return true;
    }
  }

  return false;
}
