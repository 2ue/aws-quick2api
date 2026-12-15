import crypto from "node:crypto";
import { callOAuthQbsEvent } from "./oauth-qbs.js";
import { parseQuickCredential } from "./outpost-singleton.js";
import { callWebQbsProxy } from "./web-client.js";

/**
 * Account-level built-in extensions (AWS Quick skills & connectors) visibility and opt-in disable.
 *
 * - Skills: `api/capabilities?force_refresh=true` (`skills[].enabled`), toggled via `ws-rpc` `skill_toggle`.
 * - Connectors: tool names from `api/capabilities.allToolNames` -> `api/resolve-pps-ids` ->
 *   PPS root `permissions/batch-get` / `permissions/batch-update` (`ALWAYS_DENY` + `forbid` cedar policy).
 */
export interface AccountExtensionsSnapshot {
  skillsEnabled: number;
  skillsTotal: number;
  connectorsEnabled: number;
  connectorsTotal: number;
}

export interface AccountExtensionsDisabled {
  skills: number;
  connectors: number;
  /** Connectors that remained non-`ALWAYS_DENY` after write verification. */
  stillEnabled: string[];
}

export type ParsedQuickCred = ReturnType<typeof parseQuickCredential>;

const MAX_USER_ID_CACHE = 1024;
const userIdCache = new Map<string, string>();

export function clearAccountExtensionUserIdCache(accountKey?: string): void {
  if (!accountKey) {
    userIdCache.clear();
    return;
  }
  userIdCache.delete(accountKey);
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Unwraps nested `{type, id, status, headers, body}` JSON envelopes returned by qbs-event/qbsproxy. */
function unwrapEnvelope(raw: unknown): Record<string, unknown> | null {
  let cur: unknown = raw;
  for (let i = 0; i < 3; i += 1) {
    if (typeof cur === "string") {
      try {
        cur = JSON.parse(cur);
        continue;
      } catch {
        return null;
      }
    }
    const rec = asRecord(cur);
    if (!rec) return null;
    if (rec.body !== undefined) {
      cur = rec.body;
      continue;
    }
    return rec;
  }
  return asRecord(cur);
}

function pickFramePayload(raw: unknown, frameType: string): Record<string, unknown> | null {
  const obj = unwrapEnvelope(raw);
  if (!obj) return null;
  const frames = Array.isArray(obj.frames) ? obj.frames : null;
  if (frames) {
    for (const f of frames) {
      const frame = asRecord(f);
      if (!frame || frame.type !== frameType) continue;
      const payload = asRecord(frame.payload);
      if (payload) return payload;
    }
  }
  return obj;
}

async function callAccountApi(
  cred: ParsedQuickCred,
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown>,
  proxyUrl: string | undefined,
  noInvocations: boolean,
): Promise<unknown> {
  if (cred.mode === "oauth" && cred.oauth) {
    const qIdx = path.indexOf("?");
    if (qIdx >= 0) {
      const cleanPath = path.slice(0, qIdx);
      const extraQuery: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(path.slice(qIdx + 1))) {
        extraQuery[k] = v;
      }
      return callOAuthQbsEvent(cred.oauth, cleanPath, method, body, proxyUrl, undefined, extraQuery);
    }
    return callOAuthQbsEvent(cred.oauth, path, method, body, proxyUrl);
  }
  if (cred.mode === "web" && cred.web) {
    return callWebQbsProxy(cred.web, path, method, body, proxyUrl, undefined, undefined, { noInvocations });
  }
  throw new Error("Account extensions require an oauth: or web: credential.");
}

async function readCapabilities(
  cred: ParsedQuickCred,
  proxyUrl?: string,
): Promise<{ skills: Array<{ id: string; enabled: boolean }>; toolNames: string[] }> {
  const raw = await callAccountApi(cred, "api/capabilities?force_refresh=true", "GET", {}, proxyUrl, false);
  const payload = pickFramePayload(raw, "capabilities_list");
  const skillList = Array.isArray(payload?.skills) ? payload.skills : [];
  const skills: Array<{ id: string; enabled: boolean }> = [];
  for (const item of skillList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.skill_id === "string" ? rec.skill_id : "";
    if (!id) continue;
    skills.push({ id, enabled: rec.enabled === true });
  }
  const rawTools = Array.isArray(payload?.allToolNames) ? payload.allToolNames : [];
  const toolNames = rawTools.filter((t): t is string => typeof t === "string" && t.length > 0);
  return { skills, toolNames };
}

async function resolveConnectorIds(
  cred: ParsedQuickCred,
  toolNames: string[],
  proxyUrl?: string,
): Promise<Map<string, Set<string>>> {
  const byConnector = new Map<string, Set<string>>();
  const chunkSize = 64;
  for (let i = 0; i < toolNames.length; i += chunkSize) {
    const chunk = toolNames.slice(i, i + chunkSize);
    let payload: Record<string, unknown> | null = null;
    try {
      payload = unwrapEnvelope(
        await callAccountApi(cred, "api/resolve-pps-ids", "POST", { tool_names: chunk }, proxyUrl, false),
      );
    } catch {
      continue;
    }
    if (!payload) continue;
    const results = asRecord(payload.results);
    const entries = results ? Object.values(results) : Object.values(payload);
    for (const value of entries) {
      const entry = asRecord(value);
      if (!entry) continue;
      const pairs = Array.isArray(entry.pairs) ? entry.pairs : [];
      for (const p of pairs.length ? pairs : [entry]) {
        const pair = asRecord(p);
        const cid = typeof pair?.connector_id === "string" ? pair.connector_id : "";
        const aid = typeof pair?.action_id === "string" ? pair.action_id : "";
        if (!cid) continue;
        let set = byConnector.get(cid);
        if (!set) {
          set = new Set<string>();
          byConnector.set(cid, set);
        }
        if (aid) set.add(aid);
      }
    }
  }
  return byConnector;
}

export async function resolveIdentityUserId(cred: ParsedQuickCred, proxyUrl?: string): Promise<string> {
  const key =
    cred.mode === "oauth" && cred.oauth
      ? `oauth:${cred.oauth.accountId || ""}:${cred.oauth.clientId}`
      : cred.mode === "web" && cred.web
        ? `web:${cred.web.accountId}:${crypto.createHash("sha256").update(cred.web.email || cred.web.cookie).digest("hex").slice(0, 16)}`
        : "";
  if (key) {
    const cached = userIdCache.get(key);
    if (cached) {
      userIdCache.delete(key);
      userIdCache.set(key, cached);
      return cached;
    }
  }
  try {
    const raw = await callAccountApi(cred, "api/chat-agents", "GET", {}, proxyUrl, false);
    const text = JSON.stringify(raw);
    const m = /arn:aws:quicksight:[^"\\]+user-internal[^"\\]*/.exec(text);
    if (m) {
      if (key) {
        if (userIdCache.size >= MAX_USER_ID_CACHE) {
          const oldest = userIdCache.keys().next().value;
          if (oldest !== undefined) userIdCache.delete(oldest);
        }
        userIdCache.set(key, m[0]);
      }
      return m[0];
    }
  } catch {
    // best-effort lookup
  }
  return "";
}

interface ConnectorPolicyState {
  preferenceValue: string;
  enabled: boolean | null;
  targetUserId: string;
}

async function readConnectorPolicies(
  cred: ParsedQuickCred,
  connectorIds: string[],
  proxyUrl?: string,
  userId?: string,
): Promise<Map<string, ConnectorPolicyState>> {
  const out = new Map<string, ConnectorPolicyState>();
  if (!connectorIds.length) return out;
  const chunkSize = 5;
  for (let i = 0; i < connectorIds.length; i += chunkSize) {
    const chunk = connectorIds.slice(i, i + chunkSize);
    const queries: Record<string, unknown[]> = {};
    for (const id of chunk) queries[id] = [];
    const body: Record<string, unknown> = { connectorQueries: queries, scope: "USER", surface: "WEB" };
    if (userId) body.identityContext = { userId };
    let payload: Record<string, unknown> | null = null;
    try {
      payload = unwrapEnvelope(await callAccountApi(cred, "permissions/batch-get", "POST", body, proxyUrl, true));
    } catch {
      continue;
    }
    const policies = asRecord(payload?.connectorPolicies);
    if (!policies) continue;
    for (const [cid, value] of Object.entries(policies)) {
      if (!Array.isArray(value) || value.length === 0) continue;
      const entries = value.map((v) => asRecord(v)).filter((r): r is Record<string, unknown> => r !== null);
      if (entries.length === 0) continue;
      const first = entries[0]!;
      const allAlwaysDeny = entries.every((e) => e.preferenceValue === "ALWAYS_DENY");
      const targetUserId =
        entries.map((e) => (typeof e.targetUserId === "string" ? e.targetUserId : "")).find((s) => s.length > 0) || "";
      out.set(cid, {
        preferenceValue: allAlwaysDeny
          ? "ALWAYS_DENY"
          : (typeof first.preferenceValue === "string" && first.preferenceValue !== "ALWAYS_DENY"
              ? first.preferenceValue
              : entries.map((e) => (typeof e.preferenceValue === "string" ? e.preferenceValue : "")).find((p) => p && p !== "ALWAYS_DENY") || ""),
        enabled: entries.some((e) => e.enabled === true) ? true : typeof first.enabled === "boolean" ? first.enabled : null,
        targetUserId,
      });
    }
  }
  return out;
}

export function buildConnectorDenyPayload(
  connectorIds: string[],
  scopeId: string,
  actionsByConnector?: Map<string, Set<string>>,
): Record<string, unknown> {
  const connectorPolicies: Record<string, unknown[]> = {};
  for (const id of connectorIds) {
    const actions = [...(actionsByConnector?.get(id) ?? [])];
    const actionIds = actions.length ? actions : ["_ALL"];
    connectorPolicies[id] = actionIds.map((actionId) => ({
      actionId,
      preferenceValue: "ALWAYS_DENY",
      enabled: false,
      surface: "WEB",
      scopeId,
      cedarPolicies: [{ cedar: "forbid(principal, action, resource);", behavior: "DENY" }],
    }));
  }
  return { scope: "USER", connectorPolicies };
}

export async function readAccountExtensions(
  cred: ParsedQuickCred,
  proxyUrl?: string,
): Promise<AccountExtensionsSnapshot> {
  const { skills, toolNames } = await readCapabilities(cred, proxyUrl);
  let connectorsTotal = 0;
  let connectorsEnabled = 0;
  // PPS `permissions/batch-get` lives on qbsproxy account root (`noInvocations: true`),
  // which is reachable via Web Cookie transport (`cred.mode === "web"`); skip doomed PPS calls on OAuth.
  if (cred.mode === "web" && toolNames.length > 0) {
    try {
      const byConnector = await resolveConnectorIds(cred, toolNames, proxyUrl);
      const ids = [...byConnector.keys()];
      if (ids.length > 0) {
        const userId = await resolveIdentityUserId(cred, proxyUrl);
        const policies = await readConnectorPolicies(cred, ids, proxyUrl, userId || undefined);
        if (policies.size > 0) {
          connectorsTotal = ids.length;
          for (const id of ids) {
            const state = policies.get(id);
            if (state && state.preferenceValue === "ALWAYS_DENY") continue;
            connectorsEnabled += 1;
          }
        }
      }
    } catch {
      // best-effort connector read; skills count remains accurate
    }
  }
  return {
    skillsEnabled: skills.filter((s) => s.enabled).length,
    skillsTotal: skills.length,
    connectorsEnabled,
    connectorsTotal,
  };
}

export async function disableAccountExtensions(
  cred: ParsedQuickCred,
  proxyUrl?: string,
): Promise<AccountExtensionsDisabled> {
  const { skills, toolNames } = await readCapabilities(cred, proxyUrl);
  let disabledSkills = 0;
  for (const skill of skills) {
    if (!skill.enabled) continue;
    try {
      await callAccountApi(
        cred,
        "api/ws-rpc",
        "POST",
        { type: "skill_toggle", payload: { skill_id: skill.id, enabled: false } },
        proxyUrl,
        false,
      );
      disabledSkills += 1;
    } catch {
      // keep going for remaining skills
    }
  }

  let disabledConnectors = 0;
  const stillEnabled: string[] = [];
  if (cred.mode === "web" && toolNames.length > 0) {
    try {
      const byConnector = await resolveConnectorIds(cred, toolNames, proxyUrl);
      const ids = [...byConnector.keys()];
      if (ids.length > 0) {
        const userId = await resolveIdentityUserId(cred, proxyUrl);
        const before = await readConnectorPolicies(cred, ids, proxyUrl, userId || undefined);
        const scopeId = userId || [...before.values()].map((p) => p.targetUserId).find((v) => v.length > 0) || "";
        if (before.size > 0 && scopeId) {
          const toDeny = ids.filter((id) => before.get(id)?.preferenceValue !== "ALWAYS_DENY");
          if (toDeny.length > 0) {
            const toDenySet = new Set(toDeny);
            for (const id of toDeny) {
              try {
                await callAccountApi(
                  cred,
                  "permissions/batch-update",
                  "POST",
                  buildConnectorDenyPayload([id], scopeId, byConnector),
                  proxyUrl,
                  true,
                );
              } catch {
                // rejected connector must not abort verification read-back
              }
            }
            await new Promise((r) => setTimeout(r, 800));
            const after = await readConnectorPolicies(cred, ids, proxyUrl, scopeId || undefined);
            for (const id of ids) {
              if (after.get(id)?.preferenceValue === "ALWAYS_DENY") {
                if (toDenySet.has(id)) disabledConnectors += 1;
              } else {
                stillEnabled.push(id);
              }
            }
          }
        }
      }
    } catch {
      // best-effort connector disable
    }
  }
  return { skills: disabledSkills, connectors: disabledConnectors, stillEnabled };
}
