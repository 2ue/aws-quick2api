import re

# 1. key-pool.ts: import crypto + redactSecrets
p = 'src/core/key-pool.ts'
s = open(p, encoding='utf-8').read()
anchor = 'import { registerOAuthTokenSink, type RefreshedOAuthTokens } from "../aws-quick/oauth-token-store.js";'
assert anchor in s
s = s.replace(anchor, anchor + '\nimport crypto from "node:crypto";\nimport { redactSecrets } from "../utils/hash.js";', 1)

# 495 行:feat 的 per-slot maxConcurrent 初始化 → 映射到 main 的 maxInflightPerSlot
m = re.search(r'maxConcurrent: this\.accountMaxConcurrent', s)
if m:
    s = s.replace('maxConcurrent: this.accountMaxConcurrent', 'maxConcurrent: this.maxInflightPerSlot', 1)

# 752 行:possibly undefined
s = s.replace('slot.maxConcurrent', 'slot.maxConcurrent ?? this.maxInflightPerSlot')

# 1081-1087:updateSlotMeta patch 类型加字段
old_patch = """    patch: {
      enabled?: boolean;
      label?: string;
      group?: string | null;
      proxyUrl?: string;
      chatAgentId?: string;
      chatAgentAutoManaged?: boolean;
      clearCooldown?: boolean;
    },"""
new_patch = """    patch: {
      enabled?: boolean;
      label?: string;
      group?: string | null;
      proxyUrl?: string;
      chatAgentId?: string;
      chatAgentAutoManaged?: boolean;
      clearCooldown?: boolean;
      maxConcurrent?: number;
      weight?: number;
    },"""
assert old_patch in s, "updateSlotMeta patch type not found"
s = s.replace(old_patch, new_patch, 1)
open(p, 'w', encoding='utf-8').write(s)
print("key-pool patched")

# 2. slot-health.ts: reportQuotaExhaustedInPool 加 retryAtMs
p = 'src/core/key-pool/slot-health.ts'
s = open(p, encoding='utf-8').read()
m = re.search(r'export function reportQuotaExhaustedInPool\(\s*ctx: SlotHealthContext,\s*rawKey: string,\s*requestedModel: string,\s*reasonDetail\?: string,?\s*\): void \{', s)
assert m, "reportQuotaExhaustedInPool signature not found"
sig = m.group(0)
new_sig = sig.replace('reasonDetail?: string,', 'reasonDetail?: string,\n  retryAtMs?: number,').replace(',?\\s*\\): void \\{', '')  # keep simple
new_sig = re.sub(r',?\s*\): void \{$', ',\n  retryAtMs?: number,\n): void {', sig)
s = s.replace(sig, new_sig, 1)
# autoResetAtMs 使用 retryAtMs:找函数体内 parseResetTime/autoReset 赋值处
m2 = re.search(r'(slot\.autoResetAtMs = [^\n]*\n)', s)
if m2:
    print("autoReset line:", m2.group(1).strip()[:120])
open(p, 'w', encoding='utf-8').write(s)
print("slot-health signature extended")

# 3. WebAdminContext 加 admission(admin-routes barrel 或 route-helpers)
import subprocess
for cand in ['src/web/admin/route-helpers.ts', 'src/web/admin-routes.ts']:
    try:
        s2 = open(cand, encoding='utf-8').read()
        if 'WebAdminContext' in s2:
            m3 = re.search(r'export interface WebAdminContext \{[^}]*\}', s2, re.S)
            if m3:
                print("WebAdminContext in", cand)
            break
    except FileNotFoundError:
        continue
