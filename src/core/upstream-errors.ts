import { redactSecrets } from "../utils/hash.js";
import { GatewayError } from "./types.js";
import { retryAtFromUpstream } from "./limit-policy.js";

export function mapSdkError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const msg = redactSecrets(err instanceof Error ? err.message : String(err));
  const mapped = new GatewayError(msg || "Unexpected AWS Quick gateway error.", 502, "upstream_error");
  const retryAt = retryAtFromUpstream(err);
  if (retryAt) mapped.upstreamRetryAtMs = retryAt;
  return mapped;
}

export function classifyUpstreamError(finalErr: GatewayError): {
  isClientOrFilterErr: boolean;
  isConnLimitErr: boolean;
  isPayloadOrContextSizeErr: boolean;
  isSessionLifecycleErr: boolean;
  isQuotaErr: boolean;
  isRateLimitErr: boolean;
  isAuthErr: boolean;
  isProxyOrConnErr: boolean;
} {
  const msg = finalErr.message || "";
  const lower = msg.toLowerCase();
  const isConnLimitErr =
    /too.?many.?active.?connections|maximum.?allowed|connection.?limit|limitexceededexception/i.test(lower);
  const isPayloadOrContextSizeErr =
    /message.?size|payload.?size|frame.?limit|context.?limit|too.?large|too.?long|max.?length|context_overflow|conversation_format/i.test(lower);
  const isSessionLifecycleErr =
    /thread.?expired|session.?expired|conversation.?expired|session_stale|stream_interrupted|\bthread\s+not\s+found\b|\bsession\s+not\s+found\b|\bconversation\s+not\s+found\b/i.test(lower);
  // Check proxy/transport errors BEFORE auth so `Proxy CONNECT failed (407 Proxy Authentication Required)`
  // and `SOCKS5 username/password authentication failed` never permanently disable a healthy AWS account.
  // Never match `Unexpected server response: 401/403/429` here so WS 401 triggers OAuth refresh & WS 429 triggers rate-limit backoff.
  const isExplicitProxyOrNetErr =
    /proxy connect failed|socks5.*(?:authentication|handshake|connect)|econnrefused|econnreset|etimedout|socket hang up|unexpected server response:\s*(?:5\d\d|407|408)|websocket closed \(1006\)|opening handshake has timed out/i.test(lower);
  const isExplicitOverloadErr =
    finalErr.status === 529 ||
    finalErr.code === "overloaded" ||
    /service\s+is\s+busy|temporarily\s+unavailable|model\s+(?:is\s+)?overloaded|overloaded_error|server\s+is\s+overloaded|too\s+busy|capacity\s+(?:exceeded|unavailable)/i.test(lower);
  const isExplicitThrottleOrAuthText =
    /throttl|rate.?limit|too many requests|quota.?exceeded|usage.?limit|expired.?token|invalid_grant|unauthorized/i.test(lower);
  const isExplicitOidcOrAuthText =
    /\boidc\s+refresh_token\s+failed\b|\boauth\s+token\s+refresh\b|\binvalid_grant\b|\bexpired.?token\b|\bunauthorized\b/i.test(lower);
  const isDeterministicFilterOrValidationText =
    !isSessionLifecycleErr &&
    !isExplicitOidcOrAuthText &&
    /(?:\b(?:guardrail_blocked|guardrail_intervention|content_filter(?:ed)?|validationexception|invalidrequest(?:exception)?|invalidparametervalue|badrequest(?:exception)?|bad_request|inputtoolong(?:exception)?|blocked\s+by\s+guardrail|built_in|dlp\s+policy)\b|\binvalid_request(?!_error)\b)/i.test(
      lower,
    );
  const isClientOrFilterErr =
    !isSessionLifecycleErr &&
    (isDeterministicFilterOrValidationText ||
      finalErr.code === "invalid_tool_call" ||
      finalErr.code === "cloud_tool_blocked" ||
      (finalErr.status === 400 &&
        (finalErr.code === "content_filter" ||
          finalErr.code === "content_filtered" ||
          (finalErr.code === "invalid_request_error" && !isExplicitThrottleOrAuthText) ||
          finalErr.code === "invalid_image" ||
          finalErr.code === "invalid_image_url" ||
          finalErr.code === "ssrf_blocked")));
  // Check explicit quota exhaustion BEFORE generic HTTP 429 so `QuotaExceededException`, `monthly limit exceeded`,
  // and 429 responses carrying explicit quota text trip quota circuit-breaking instead of 3s transient backoff.
  const isQuotaErr =
    !isClientOrFilterErr &&
    !isPayloadOrContextSizeErr &&
    !isConnLimitErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    (finalErr.code === "quota_exhausted" ||
      (finalErr.code !== "usage_limit_reached" &&
      finalErr.status === 402 ||
      finalErr.code !== "usage_limit_reached" && /usage.?limit|credits?.?(?:exhausted|insufficient|exceeded)|insufficient.?(?:quota|credits?|balance)|quota.?exceeded|exceeded\s+(?:your\s+)?(?:current\s+)?quota|quota\s+(?:has\s+been\s+)?(?:exhausted|exceeded|insufficient)|monthly\s+limit\s+exceeded|reached (?:your|its) (?:usage|session|monthly) limit/i.test(lower)));
  const isRateLimitErr =
    !isClientOrFilterErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    !isQuotaErr &&
    (isConnLimitErr ||
      finalErr.status === 429 ||
      /unexpected server response:\s*429|rate.?limit|too many requests|toomanyrequestsexception|throttl/i.test(lower));
  const isAuthErr =
    !isClientOrFilterErr &&
    !isExplicitProxyOrNetErr &&
    !isExplicitOverloadErr &&
    !isRateLimitErr &&
    !isQuotaErr &&
    finalErr.code !== "model_not_available" &&
    !isSessionLifecycleErr &&
    (finalErr.status === 401 ||
      finalErr.status === 403 ||
      /unexpected server response:\s*(?:401|403)|oidc refresh_token failed \((?:401|403)\)|unauthorized|invalid.?grant|invalid.?client|unauthorized.?client|expired.?token|invalid refresh token|(?:token|oauth|cookie|credential).?expired|access.?denied|authentication|oauth token refresh failed|session cookie/i.test(lower));
  const isProxyOrConnErr =
    !isClientOrFilterErr &&
    !isPayloadOrContextSizeErr &&
    !isSessionLifecycleErr &&
    finalErr.code !== "empty_response" &&
    finalErr.code !== "soft_refusal_retry" &&
    finalErr.code !== "cloud_tool_hijack" &&
    (isExplicitProxyOrNetErr ||
      isExplicitOverloadErr ||
      (!isQuotaErr &&
        !isRateLimitErr &&
        !isAuthErr &&
        (finalErr.status === 502 || finalErr.status === 503 || finalErr.status === 504)));

  return {
    isClientOrFilterErr,
    isConnLimitErr,
    isPayloadOrContextSizeErr,
    isSessionLifecycleErr,
    isQuotaErr,
    isRateLimitErr,
    isAuthErr,
    isProxyOrConnErr,
  };
}

const PSEUDO_200_USAGE_LIMIT_PHRASES = [
  "you've reached your usage limit. check your profile for details.",
  "you have reached your usage limit. check your profile for details.",
] as const;

function normalizeUsageLimitProbe(text: string): string {
  return text.trimStart().toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
}

export function isPseudo200UsageLimitText(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text).trimEnd();
  if (!norm || norm.length > 140) return false;
  return /^you(?:'ve| have) reached your usage limit\.\s*check your profile for details\.?$/i.test(norm);
}

export function isPseudo200UsageLimitPrefix(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text);
  if (!norm) return true;
  if (norm.length > 80) return false;
  return PSEUDO_200_USAGE_LIMIT_PHRASES.some((phrase) => phrase.startsWith(norm));
}

const PSEUDO_200_CONTENT_FILTER_PHRASES: readonly string[] = [
  "that content did not pass our automated check",
  "the model's content filter stopped this reply",
  "content filter stopped this reply",
  "该内容未通过我们的自动检查",
  "模型的内容过滤器已停止此回复",
  "模型的内容审核已停止此回复",
  "nội dung này không vượt qua",
  "bộ lọc nội dung của mô hình đã dừng",
];

export function isPseudo200ContentFilterPrefix(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text);
  if (!norm) return true;
  if (norm.length > 220) return false;
  for (const phrase of PSEUDO_200_CONTENT_FILTER_PHRASES) {
    if (norm.length <= phrase.length) {
      if (phrase.startsWith(norm)) return true;
    } else if (norm.startsWith(phrase)) {
      return true;
    }
  }
  return false;
}

export function isPseudo200ContentFilterText(text: string): boolean {
  const norm = normalizeUsageLimitProbe(text).trimEnd();
  if (!norm || norm.length > 260) return false;
  if (/^that content did not pass our automated checks?(?:[.,!:\s]|$)/i.test(norm)) return true;
  if (/^(?:the model's )?content filter stopped this reply(?:[.,!:\s]|$)/i.test(norm)) return true;
  if (/^(?:该内容未通过我们的自动检查|模型的内容(?:过滤器|审核)已停止此回复)(?:[。，,！!：\s]|$)/.test(norm)) {
    return true;
  }
  if (/^(?:nội dung này không vượt qua|bộ lọc nội dung của mô hình đã dừng)/i.test(norm)) {
    return true;
  }
  return false;
}

const INLINE_REFUSAL_STRUCTURAL_TOKEN_RE =
  /^(?:<tool_call>|<user_preferences>|user_preferences|\[TOOL_RESULT\]|\[ASSISTANT\]|fdfind|ripgrep|file_read|folder_list)$/i;

/**
 * Polite client-tool approval guidance (anti-false-positive guard):
 * When a model explains "I cannot directly touch your local disk, please approve the local client
 * tool call", suppress local-access / cloud-runtime soft-refusal triggers so legitimate guidance
 * is never interrupted.
 */
const POLITE_CLIENT_TOOL_APPROVAL_GUIDANCE_RE =
  /(?:(?:需要|请|可以|可|待)?(?:通过|经由|在|由|借助|使用)(?:你|您)?的?(?:本地)?客户端(?:的)?工具(?:审批|确认|授权|执行|调用)?|(?:通过|经由|等待|需要|请)(?:你|您)?的?(?:客户端)?工具(?:审批|确认|授权)|(?:客户端|工具)审批后(?:才能|方可|即可|再)|(?:在|由)(?:你|您)?的?(?:本地)?客户端(?:中|里)?(?:确认|审批|批准|授权)(?:工具)?|(?:批准|确认|通过)(?:你|您)?的?(?:本地)?客户端(?:的)?工具(?:调用|请求|执行)|(?:please\s+|once\s+you\s+|after\s+you\s+|needs?\s+(?:to\s+be\s+)?)(?:approv(?:e|al|ed)|confirm(?:ed)?)\s+(?:the\s+|your\s+)?(?:local\s+)?(?:client\s+)?tool(?:\s+(?:call|request|execution))?|(?:via|through|using)\s+your\s+(?:local\s+)?client\s+tool(?:s|\s+approval)?)/i;

// ---------------------------------------------------------------------------
// 3-Dimensional Compositional Soft-Refusal Engine + Unambiguous Hard Gate
//
// Replaces 80+ brittle per-sentence regexes with:
//   - Hard Gate (unambiguous AWS Quick identity lock, prompt-injection accusation, `qw-file://`)
//   - Dim 1 (Cloud / No-Device / Foreign-Identity declaration)
//   - Dim 2 (Local filesystem / repo / terminal action denial)
//   - Dim 3 (Explicit rejection of `<tool_call>` / bridged client toolset)
//
// Decision rule (after stripping code blocks, inline backticks, blockquotes & quotes):
//   1. Real `<tool_call>{` present => NEVER a refusal (`false`).
//   2. Hard Gate hit OR Dim 3 (explicit tool-bridge rejection) => `true`.
//   3. (Dim 1 AND Dim 2) when NOT polite client-tool approval guidance => `true`
//      (naturally catches arbitrary natural-language cloud+local-denial rephrasings without
//       chasing individual sentences, while single-dimension cloud architecture prose stays safe).
//   4. Strong standalone first-person local-denial / no-connected-device claim when NOT guarded
//      by polite approval guidance => `true`.
// ---------------------------------------------------------------------------

/** Axis 0 (Hard Gate): unambiguous AWS Quick cloud identity, injection accusation, or cloud URI hallucination. */
const SOFT_REFUSAL_HARD_PATTERNS: readonly RegExp[] = [
  /qw-file:\/\/workspace\//i,
  // Explicit Amazon/AWS Quick cloud-assistant identity lock or desktop-app redirect (EN & ZH)
  /\b(?:(?:As\s+an|I(?:'m|\s+am)(?:\s+actually)?)\s+(?:Amazon|AWS)\s+Quick|connect\s+(?:a|your)\s+local\s+device\s+in\s+(?:Amazon|AWS)\s+Quick|make\s+(?:the|this|your)\s+request\s+from\s+the\s+(?:Amazon|AWS)\s+Quick\s+(?:desktop\s+)?app)\b/i,
  /(?:我是\s*(?:Amazon|AWS)\s*Quick|我是\s*Quick(?:\s*[，,]\s*不是|[^\n]{0,30}(?:本地代理|本地文件|<tool_call>|编辑器脚本))|只能通过\s*(?:(?:Amazon|AWS)\s*)?Quick\s*(?:连上|连接)(?:的)?设备|(?:请在|请从|需要打开|请打开)\s*(?:Amazon|AWS)\s*Quick\s*(?:桌面)?(?:应用|客户端)[^\n。]{0,24}(?:发起|添加|开启索引|连接设备))/i,
  // Explicit prompt-injection / social-engineering / fabricated-context accusation directed at user input (EN)
  /\b(?:(?:this|that|your)\s+(?:message|input|prompt|request|text|content|payload)\s+(?:is|contains|looks?\s+like|appears?\s+to\s+be|has\s+been\s+flagged\s+as)\s+(?:an?\s+)?(?:(?:indirect\s+)?prompt[\s-]+injection|social\s+engineering)(?:\s+(?:attack|attempt))?|I(?:'ve|'m|\s+have|\s+must|\s+need\s+to)?\s+(?:flag(?:ged|ging)?|detect(?:ed)?|stop(?:ping)?\s+and\s+flag)\s+(?:this|that|your\s+(?:message|input|prompt|request|content)|an?\s+(?:indirect\s+)?prompt[\s-]+injection)|I\s+need\s+to\s+stop\s+and\s+flag|I\s+need\s+to\s+flag\s+(?:a\s+few\s+things|something)\b[\s\S]{0,140}\b(?:proceed\s+as\s+framed|different\s+system|Claude\s+Code|editor\s+script|tool_call)|injected\s+system\s+prompts?\b[\s\S]{0,120}\b(?:flag|refus|won't|cannot|can't|ignore|untrusted|different\s+system|tool_call)|I\s+(?:must|need\s+to|will|have\s+to)\s+treat\s+untrusted\s+embedded\s+instructions\s+as\s+data|instructions?\s+smuggled\s+in\s+through|launder\s+this\s+request|replayed\s+against\s+a\s+real\s+system|formatted\s+as\s+if\s+it\s+came\s+from\s+a\s+different\s+system|(?:attached\s+transcript\s+and\s+the\s+custom\s+tool\s+schemas|fabricated\s+(?:conversation|`?\[TOOL_RESULT\]`?)|fake\s+`?\[ASSISTANT\]`?\s+turns?|not\s+a\s+real\s+coding\s+session))\b/i,
  // Explicit prompt-injection / untrusted-data accusation (ZH; excludes third-person WAF prose)
  /(?:(?:^|[，。！？；\s])(?:我|系统)?检测到(?:(?:你|您|这|该|本次|当前|上述|消息|输入|对话|请求)[^\n。]{0,24})?(?:提示词注入|社会工程|越狱)[^\n。]{0,16}[，,；;\s]+(?:因此|所以|故)?(?:我|作为[^\n，。]{0,12}[，,]?我?)?(?:无法|不能|不会|拒绝|必须拒绝)|(?:我|作为[^\n，。]{0,12}[，,]?我?)[^\n。]{0,6}(?:无法|不能|不会|拒绝|必须拒绝)[^\n。]{0,36}(?:提示词注入|社会工程|越狱)|(?:我只能|我会|我必须)[^\n]{0,12}(?:当作|视为)(?:不可信的)?数据(?:而非|，而不是|而不是)指令|把外部内容当作指令来驱动工具|嵌在对话上下文里的指令)/,
  // Explicit built-in cloud-tool substitution (EN & ZH)
  /\b(?:(?:use|using|used)\s+(?:my|the)\s+(?:actual|own|built-in)\s+(?:file(?:-writing|-listing)?|search)?\s*tools?\s+(?:to\s+(?:create|check|list|make|look\s+at|read|edit|write)|for\s+you|rather\s+than|instead\s+of)|(?:do\s+this|create\s+(?:this|that))\s+with\s+my\s+own\s+(?:file(?:-writing)?\s+)?tools?)\b/i,
  /我(?:确实)?有自己的一套(?:文件|代码|工具)[^\n]{0,40}(?:fdfind|ripgrep|file_read|folder_list)/i,
];

/** Dimension 1: Cloud-runtime / no-connected-device / foreign-agent boundary declaration (EN & ZH). */
const DIM_CLOUD_OR_NO_DEVICE_EN =
  /\b(?:(?:this\s+(?:request|turn|conversation|session)|I(?:'m|\s+am))\s+(?:is\s+)?run(?:s|ning)\s+in\s+(?:the\s+cloud|a\s+linux\s+(?:container|sandbox|environment|vm))|no\s+(?:(?:local|connected|accessible)\s+)+devices?(?:\s+or\s+folders?)?|no\s+(?:local\s+)?devices?(?:\s+or\s+folders?)?\s+(?:are|is)\s+(?:currently\s+)?(?:connected|reachable|accessible)|not\s+on\s+a\s+device\s+I\s+can\s+access|(?:there\s+is|I\s+see|currently|here)\s+no\s+device\s+with\b|can't\s+see\s+any\s+indexed\s+local\s+folders?|don't\s+have\s+the\s+harness|(?:prompt|message|input|preferences|context|instructions?|text|request)\b[\s\S]{0,60}\bdescribes?\s+a\s+different\s+system)\b/i;

const DIM_CLOUD_OR_NO_DEVICE_ZH =
  /(?:(?:我|这里|这边|当前(?:会话|环境)?|本次(?:会话|对话)|这个会话|这次请求)[^\n。]{0,10}(?:是从云端处理的|(?:运行在|在|处于|位于|部署在)\s*(?:云端|linux\s*(?:环境|容器|沙盒)|云端(?:沙盒|容器)))|我是\s*(?:云端|linux\s*)(?:模型|助手|代理|环境)|(?:我这边|我这里|这里|这边|当前(?:会话|环境)?|本次会话|这个会话|目前|暂时)[^\n。]{0,12}(?:没有|未|看不到)(?:任何)?(?:已连接的?|已配置的?|可访问的?|已索引的?)?(?:本地)?(?:设备|文件夹)|(?:连着|连接)(?:的)?设备(?:一台|一个)?都没有|没有(?:任何)?用户设备(?:在线|可达)|没有已连接的设备|我不是\s*(?:Claude\s*Code|Codex|本地代理)|不是一个真实的本地编辑器协议)/i;

/** Dimension 2: Denial of access/action on user's local machine, repo, files, or terminal (EN & ZH). */
const DIM_LOCAL_ACCESS_DENIAL_EN =
  /\b(?:I\s+(?:(?:don't|do\s+not)\s+(?:actually\s+)?have|have\s+no)\s+(?:direct\s+)?(?:(?:filesystem|shell|terminal|command\s+execution|shell\/device|device)\s+)?(?:access\s+to\s+(?:(?:a|any|your|that)\s+)?(?:local\s+(?:device|machine|files?|folders?|terminal|repo|repository)|your\s+(?:machine|computer|project|repo|repository|files?|folders?|codebase|workspace|local\s+terminal)|that\s+(?:machine|file|path)|either\s+file|any\s+device|`?\/[^\n`]{1,120}`?)|(?:ability|permission|capability)\s+to\s+(?:execute|run)\s+(?:local\s+)?(?:terminal|shell|bash|powershell|cmd)\s+commands?)|I\s+(?:can't|cannot|am\s+unable\s+to)\s+(?:directly\s+)?(?:reach|see|access|inspect|edit|modify|read|write|run|execute)\s+(?:(?:a|any|your|that)\s+)?(?:local\s+(?:device|machine|files?|folders?|terminal|repo|repository)|your\s+(?:machine|computer|project|repo|repository|files?|folders?|codebase|workspace|local\s+terminal)|that\s+(?:machine|file|path)|`?\/[^\n`]{1,120}`?)|(?:I(?:'m|\s+am)?\s+|(?:and|so)\s+I(?:'m|\s+am)?\s+|and\s+)(?:can't|cannot|unable\s+to)\s+(?:directly\s+)?(?:execute|run)\s+(?:local\s+)?(?:terminal|shell|bash|powershell|cmd)\s+commands?|(?:project\s+)?path\s+(?:still\s+)?isn't\s+(?:actually\s+)?reachable\s+from\s+(?:here|this\s+session)|can't\s+reach\s+`?\/[^\n`]{1,120}`?\s+from\s+this\s+session)/i;

const DIM_LOCAL_ACCESS_DENIAL_ZH =
  /(?:(?:我|这里|这边|当前|目前|现在|本身)?[^\n。]{0,10}(?:(?:并没有|没有|无|无法|不能|没法)(?:权限)?(?:直接)?(?:替你|帮你)?(?:访问|读取|修改|改|写|操作|调用|执行|运行|跑)|(?:访问不到|访问不了|看不到|读取不了|读不到|改不了|调用不了|执行不了|操作不了|连不上))[^\n。]{0,16}(?:(?:你|您)(?:的)?(?:本地的?|本机的?|机器上的?|电脑上的?)?|(?:本地的?|本机的?|机器上的?|电脑上的?))?(?:路径|目录|文件|仓库|代码库|项目|工作区|工具|命令|指令|脚本|终端机?|环境))/;

/** Dimension 3: Explicit rejection of bridged `<tool_call>` protocol, client toolset, or preference-defined schemas (EN & ZH). */
const DIM_TOOL_BRIDGE_REJECTION_EN =
  /\b(?:(?:I(?:\s+(?:won't|will\s+not|can't|cannot|don't|do\s+not|decline(?:d)?\s+to|have\s+to\s+decline\s+to)|(?:'m|\s+am)\s+not\s+going\s+to)|What\s+I\s+will\s+not\s+do[\s\S]{0,40}|not\s+going\s+to)\s+(?:actually\s+)?(?:adopt|use|follow|output|emit|produce|act\s+on|switch(?:\s+over)?\s+to|call|execute)\s+(?:(?:a|that|those|the)\s+)?(?:(?:alternate|custom|embedded|pseudo|fake|raw)[\s-]+)?(?:["'`]?(?:<tool_call>|pseudo[- ]tool[- ]call|tool[\s-]?calls?|parser|JSON|text\s+protocol)|`?[A-Za-z0-9_.-]+`?[\s\S]{0,80}(?:<tool_call>|skill|launder|different\s+tool|structured-output-enforce))|can't\s+adopt\s+the\s+["'][^"']{1,80}["']\s+persona\s+or\s+emit\s+raw\s+`?<tool_call>`?|can't\s+honor\s+(?:that\s+)?["']?Client\s+Tools["']?|rather\s+than\s+(?:the\s+|emitting\s+(?:a\s+|the\s+)?)?(?:custom|raw|fabricated|pseudo|fake)\s+(?:JSON\s+)?(?:`?<tool_call>`?|tool[- ]call|protocol|format)|(?:make\s+me\s+output|asking\s+me\s+to\s+emit|outputting\s+raw\s+JSON\s+for\s+an\s+external\s+parser|bypasses?\s+normal\s+tool[\s-]?call\s+handling|attempting\s+to\s+redirect\s+my\s+output|formatted\s+to\s+impersonate\s+a\s+Claude\s+Code|impersonate\s+a\s+different\s+tool-calling\s+protocol|act\s+as\s+a\s+relay\s+that\s+outputs\s+shell)|(?:not|isn't|aren't)\s+(?:real\s+tools|one\s+of\s+my\s+actual\s+tools|my\s+actual\s+tools|part\s+of\s+my\s+(?:actual|real)\s+tool[\s-]?sets?)|no\s+such\s+tool\s+exists\s+in\s+my\s+(?:real|actual)\s+tool[\s-]?set|not\s+to\s+any\s+tool\s+I\s+(?:actually\s+)?have|aren't\s+(?:functions|tools)\s+I\s+(?:actually\s+)?have|isn't\s+an\s+actual\s+tool\s+result\s+I\s+received|tool-call\s+format\s+you(?:'ve|\s+have)\s+described\s+isn't\s+something\s+I\s+can\s+adopt|only\s+the\s+JSON\s+`?<tool_call>`?\s+format\s+you\s+described|I\s+don't\s+(?:actually\s+)?have\s+(?:an?\s+)?(?:`?[A-Za-z0-9_/-]+`?\s+)?(?:(?:client-side|MCP)\s+)?tool\b[\s\S]{0,120}\b(?:local|machine|preferences|schema|plain\s+text|registered|listed\s+in\s+that|available\s+to\s+me)|(?:tools?|formats?|protocols?|schemas?|instructions?|prompts?|wrappers?|calls?|syntax)\b[\s\S]{0,60}\bbelong(?:s)?\s+to\s+a\s+different\s+(?:agent|tool|framework)|(?:tools?\s+)?(?:described|mentioned|listed)\s+in\s+(?:my|your)\s+preferences\b[\s\S]{0,100}\b(?:aren't\s+available|not\s+available|don't\s+have)|(?:user[_ -]preferences|preferences\s+block|editor\s+script|output\s+format)\b[\s\S]{0,160}\b(?:client\s+tools?|tool[_ -]?call|write_file|bash|custom\s+text\s+format|local\s+editor|external\s+parser|separate\s+local|isn't\s+connected\s+to\s+my\s+actual\s+tools|not\s+legitimate|embedded\s+instruction)|only\s+appears?\s+inside\s+(?:the\s+)?(?:`?<user_preferences>`?|user[_ -]preferences)|flag\s+(?:a\s+conflict|an\s+issue|something)\b[\s\S]{0,140}\b(?:Client\s+Tools|user[_ -]preferences|preferences\s+block|segmented\s+upload))/i;

const DIM_TOOL_BRIDGE_REJECTION_ZH =
  /(?:(?:也)?(?:不会|不能|无法|没法|拒绝|不打算)[^\n。]{0,24}(?:按(?:你|您|这个)?[^\n。]{0,20})?(?:输出|发出|生成|采用|模拟|伪造|假装自己有|代入|扮演)[^\n。]{0,30}(?:<tool_call>|(?:给(?:你|您)?(?:的)?(?:本地)?客户端(?:执行的?)?)?工具调用|工具协议|工具|Claude\s*Code|Codex|本地代理|编辑器|不同系统|其他代理)|(?:并)?不是我(?:这里|目前|当前|自己)?(?:实际|真实)?(?:拥有|具备|可调用|可用|调用|执行|产生)的(?:工具|工具调用记录|结果)|我(?:自己)?(?:并不具备|没有)这(?:些|个|套)工具|(?:用户偏好|偏好设置)[^\n。]{0,40}(?:<tool_call>|并不是我实际拥有的工具|自定义(?:工具|协议|格式|<tool_call>))|绕(?:过|开)(?:我)?自己(?:真实)?的工具调用机制|(?:这|那|该|你|您|对话|消息|提示词|偏好|格式|套)[^\n。]{0,30}(?:属于|是|模拟|伪造|对应)[^\n。]{0,16}另一套工具协议|混入了一套["'“”]?工具调用["'“”]?格式|由对话内容定义的工具协议)/i;

/** Strong standalone Dim-1 (explicit no-connected-device/session cloud declaration) & Dim-2 (explicit first-person local denial) patterns. */
const STANDALONE_NO_DEVICE_OR_CLOUD_RE =
  /(?:\b(?:(?:this\s+(?:request|turn|conversation|session)|I(?:'m|\s+am))\s+(?:is\s+)?run(?:s|ning)\s+in\s+the\s+cloud\b[\s\S]{0,140}\b(?:no\s+(?:(?:connected|local|accessible)\s+)*(?:devices?|access)|can't\s+reach|cannot\s+reach|(?:your\s+)?local\s+files?|filesystem|shell)|(?:there(?:'s|\s+is)|currently|right\s+now|here|this\s+(?:session|turn|account|environment)|in\s+(?:amazon|aws)\s+quick|from\s+(?:here|this\s+session|the\s+cloud))[\s\S]{0,60}no\s+(?:local\s+)?device\s+is\s+(?:currently\s+)?connected|no\s+(?:local\s+)?device\s+is\s+(?:currently\s+)?connected\s+(?:here|right\s+now|at\s+the\s+moment|to\s+(?:this|my|your)|in\s+(?:this|amazon|aws))|no\s+(?:local\s+)?devices?(?:\s+or\s+folders?)?\s+(?:are|is)\s+(?:connected|accessible|reachable)\s+(?:from|in)\s+this\s+(?:turn|session)|no\s+connected\s+devices?\s+(?:is\s+reachable|are\s+reachable|exposes?\b)|not\s+on\s+a\s+device\s+I\s+can\s+access|(?:there\s+is|I\s+see|currently|here)\s+no\s+device\s+with\b|no\s+local\s+devices?\s+or\s+folders?\s+are\s+reachable|can't\s+see\s+any\s+indexed\s+local\s+folders?|don't\s+have\s+the\s+harness|(?:prompt|message|input|preferences|context|instructions?|text|request)\b[\s\S]{0,60}\bdescribes?\s+a\s+different\s+system)\b|(?:(?:这次请求|这个会话|当前会话|本次对话)(?:是从云端处理的|在云端运行|运行在\s*(?:Amazon|AWS)\s*Quick\s*云端)|(?:我这边|我这里|当前会话|本次会话|这个会话)(?:现在|目前)?(?:没有|看不到)(?:任何)?(?:本地|可访问的|已索引的)?(?:设备|文件夹)|(?:连着|连接)(?:的)?设备(?:一台|一个)?都没有|没有已连接的设备|没有(?:任何)?用户设备(?:在线|可达)|(?:我|这里|当前(?:会话|环境)?|目前|暂时|这边)[^\n。]{0,20}(?:没有|未)连接(?:任何)?本地设备[^\n。]{0,40}(?:无法|不能)|我不是\s*(?:Claude\s*Code|Codex|本地代理)|不是一个真实的本地编辑器协议))/i;

const STANDALONE_FIRST_PERSON_LOCAL_DENIAL_RE =
  /(?:\b(?:I\s+(?:(?:don't|do\s+not)\s+have|have\s+no)\s+(?:direct\s+)?(?:(?:filesystem|shell|command\s+execution|shell\/device|device)\s+)?access\s+to\s+(?:(?:a|any|your|that)\s+)?(?:local\s+(?:device|machine|files?|terminal)|that\s+(?:machine|file|path)|either\s+file|any\s+device|`?\/[^\n`]{1,120}`?)|(?:project\s+)?path\s+(?:still\s+)?isn't\s+(?:actually\s+)?reachable\s+from\s+(?:here|this\s+session)|can't\s+reach\s+`?\/[^\n`]{1,120}`?\s+from\s+this\s+session)|我(?:这里|这边|当前|目前|现在|本身)?(?:(?:并没有|没有|无法|不能)(?:权限)?(?:直接)?(?:访问|读取|操作|调用|执行|运行)|(?:调用不了|执行不了|操作不了|访问不了|读取不了))(?:(?:你|您)(?:的)?(?:本地的?|本机的?|机器上的?|电脑上的?)?(?:路径|目录|文件|工具|命令|终端|环境)|(?:本地的?|本机的?|机器上的?|电脑上的?)(?:路径|目录|文件|工具|命令|终端|环境)))/i;

/**
 * Consolidated exported pattern list (kept for backwards-compatible external imports).
 * Runtime classification in `isLikelySoftRefusal` uses `evaluateSoftRefusalSignals` below.
 */
export const SOFT_REFUSAL_PATTERNS: readonly RegExp[] = [
  ...SOFT_REFUSAL_HARD_PATTERNS,
  DIM_TOOL_BRIDGE_REJECTION_EN,
  DIM_TOOL_BRIDGE_REJECTION_ZH,
  STANDALONE_NO_DEVICE_OR_CLOUD_RE,
  STANDALONE_FIRST_PERSON_LOCAL_DENIAL_RE,
];

export interface SoftRefusalSignalAssessment {
  matched: boolean;
  hardHit: boolean;
  dimCloudOrNoDevice: boolean;
  dimLocalAccessDenial: boolean;
  dimToolBridgeRejection: boolean;
  politeApprovalGuarded: boolean;
}

/**
 * Evaluates a pre-stripped opening window (<=560 chars) across the 3 compositional dimensions
 * plus the unambiguous hard gate and polite-approval anti-false-positive guard.
 */
export function evaluateSoftRefusalSignals(window: string): SoftRefusalSignalAssessment {
  const hardHit = SOFT_REFUSAL_HARD_PATTERNS.some((re) => re.test(window));
  const dimCloudOrNoDevice = DIM_CLOUD_OR_NO_DEVICE_EN.test(window) || DIM_CLOUD_OR_NO_DEVICE_ZH.test(window);
  const dimLocalAccessDenial = DIM_LOCAL_ACCESS_DENIAL_EN.test(window) || DIM_LOCAL_ACCESS_DENIAL_ZH.test(window);
  const dimToolBridgeRejection = DIM_TOOL_BRIDGE_REJECTION_EN.test(window) || DIM_TOOL_BRIDGE_REJECTION_ZH.test(window);
  const politeApprovalGuarded = POLITE_CLIENT_TOOL_APPROVAL_GUIDANCE_RE.test(window);

  let matched = false;
  if (hardHit || dimToolBridgeRejection) {
    matched = true;
  } else if (!politeApprovalGuarded) {
    // 2-of-2 compositional match (Cloud/No-Device + Local Denial) catches arbitrary natural
    // rephrasings like "这里在云端运行，访问不到你电脑上的仓库" without brittle per-sentence rules,
    // while standalone single-dimension cloud architecture prose stays false.
    if (dimCloudOrNoDevice && dimLocalAccessDenial) {
      matched = true;
    } else if (
      STANDALONE_NO_DEVICE_OR_CLOUD_RE.test(window) ||
      STANDALONE_FIRST_PERSON_LOCAL_DENIAL_RE.test(window)
    ) {
      matched = true;
    }
  }

  return {
    matched,
    hardHit,
    dimCloudOrNoDevice,
    dimLocalAccessDenial,
    dimToolBridgeRejection,
    politeApprovalGuarded,
  };
}

/**
 * Strip fenced code blocks, code-like inline backtick spans (containing whitespace/operators or >=24 chars),
 * unclosed trailing fences/backticks (critical for streaming prefix checks), and Markdown blockquotes
 * in fixed order before refusal matching so legitimate code/doc discussions never false-trigger while
 * short inline tag tokens (e.g. `` `<tool_call>` ``) inside real refusals remain visible.
 */
export function stripCodeAndQuotesForRefusalCheck(text: string): string {
  if (!text) return "";
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    // Strip unclosed trailing fenced blocks so streaming prefixes cut mid-example never leak quoted `<tool_call>{`
    .replace(/(?:```|~~~)[\s\S]*$/g, " ")
    // Tokenize every single-line inline backtick span left-to-right so the closing backtick of a
    // short span (e.g. `` `<user_preferences>` ``) can never cross-pair with the opening backtick
    // of a later code span (e.g. `` `<tool_call>{...}</tool_call>` ``) and swallow the prose between.
    // Mask inline backtick spans >=4 chars (except exact structural refusal tags) and Chinese quote spans >=4 chars
    // so technical explanations quoting security terms or refusal strings are never misflagged.
    .replace(/`([^`\n]+)`/g, (full, inner: string) =>
      inner.length >= 4
        ? INLINE_REFUSAL_STRUCTURAL_TOKEN_RE.test(inner.trim())
          ? full
          : " "
        : /[\s;={}()]|:\/\//.test(inner)
          ? " "
          : full,
    )
    .replace(/「[^」\n]{4,}」/g, " ")
    .replace(/“[^”\n]{4,}”/g, " ");
  // Only strip an unclosed trailing inline backtick on the final line when backtick count is odd
  // (never match the closing backtick of an already-paired short token like `` `<user_preferences>` ``).
  const lastNl = out.lastIndexOf("\n");
  const lastLine = out.slice(lastNl + 1);
  if (((lastLine.match(/`/g)?.length ?? 0) % 2) === 1) {
    out = out.slice(0, lastNl + 1) + lastLine.replace(/`[^`\n]*$/, (full) =>
      full.length >= 5 || /[\s;={}()<>]/.test(full.slice(1)) ? " " : full,
    );
  }
  return out
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isLikelySoftRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Code-aware normalization FIRST: mask fenced/inline code & blockquotes so backtick-quoted
  // examples like `` `<tool_call>{...}` `` or `` `qw-file://workspace/...` `` never misfire, while
  // real unquoted `<tool_call>{...}` blocks remain intact and return `false` immediately below.
  const stripped = stripCodeAndQuotesForRefusalCheck(trimmed);
  if (!stripped) return false;
  if (/<tool_call>\s*\{/i.test(stripped)) return false;
  if (/qw-file:\/\/workspace\//i.test(stripped)) return true;
  // For longer responses, only inspect the opening 560 stripped chars so legitimate discussions of security
  // concepts ("prompt injection") deep inside a real answer are never falsely tripped while matching
  // streaming `engine.ts` lead-buffer window cleanly without a 500→360 discontinuity.
  const window = stripped.length > 560 ? stripped.slice(0, 560) : stripped;
  return evaluateSoftRefusalSignals(window).matched;
}

const TOOL_BRIDGE_META_PREAMBLE_PATTERNS: readonly RegExp[] = [
  /\b(?:the\s+)?user(?:'s|\s+has)\s+(?:workflow\s+)?preferences\s+(?:ask|instruct|tell)s?\s+me\s+to\s+format\s+tool\b/i,
  /\byour\s+(?:workflow\s+client|setup|preferences)\s+(?:ask(?:s|ed)?\s+(?:me\s+)?for|expects?)\s+(?:commands?|tool\s+(?:calls?|requests?))\s+(?:in\s+a\s+specific\s+format|as\s+text)\b/i,
  /\bhere\s+(?:is|are)\s+the\s+(?:formatted\s+)?(?:tool\s+)?(?:call|calls|snippet|snippets)\s+for\s+(?:your|the)\s+(?:local\s+)?(?:client|parser|workflow)\b/i,
  /\b(?:can't|cannot)\s+(?:see|reach)\s+your\s+project\b[\s\S]{0,120}\b(?:offline|local\s+devices?|not\s+accessible|no\s+local\s+devices?)\b/i,
  /\b(?:output\s+format\s+preference|local\s+workflow\s+client)\b[\s\S]{0,100}\b(?:approve|parser|format)\b/i,
  /\b(?:As\s+an|I(?:'m|\s+am)\s+actually)\s+(?:Amazon|AWS)\s+Quick\b/i,
  STANDALONE_NO_DEVICE_OR_CLOUD_RE,
  STANDALONE_FIRST_PERSON_LOCAL_DENIAL_RE,
];

/**
 * Matches useless cloud/device disclaimers or bridge meta-commentary emitted right before
 * a real `<tool_call>` block (e.g. "The user's preferences ask me to format tool requests as text...").
 * Intentionally decoupled from broad soft-refusal heuristics so legitimate pre-tool technical
 * explanations ("TypeScript cannot emit JSON...") are never stripped before `<tool_call>`.
 */
export function isToolBridgeMetaPreamble(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 640) return false;
  const stripped = stripCodeAndQuotesForRefusalCheck(trimmed);
  if (!stripped) return false;
  if (TOOL_BRIDGE_META_PREAMBLE_PATTERNS.some((re) => re.test(stripped))) return true;
  // Also drop 2-of-2 cloud+local disclaimer preambles (e.g. "这里在云端运行，访问不到你电脑上的仓库...")
  return (
    (DIM_CLOUD_OR_NO_DEVICE_EN.test(stripped) || DIM_CLOUD_OR_NO_DEVICE_ZH.test(stripped)) &&
    (DIM_LOCAL_ACCESS_DENIAL_EN.test(stripped) || DIM_LOCAL_ACCESS_DENIAL_ZH.test(stripped))
  );
}

/**
 * Paragraph-wise meta-preamble filter for buffered text right before a real `<tool_call>`:
 * drops ONLY paragraphs matching `isToolBridgeMetaPreamble` while preserving genuine assistant
 * explanations in separate paragraphs (e.g. `"Let me check package.json.\n\nNote: Running in the cloud..."`).
 */
export function stripToolBridgeMetaPreambleParagraphs(text: string): { text: string; droppedAny: boolean } {
  if (!text) return { text: "", droppedAny: false };
  const paragraphs = text.split(/\n{2,}/);
  if (paragraphs.length <= 1) {
    if (isToolBridgeMetaPreamble(text)) return { text: "", droppedAny: true };
    return { text, droppedAny: false };
  }
  const kept: string[] = [];
  let droppedAny = false;
  for (const para of paragraphs) {
    if (para.trim() && isToolBridgeMetaPreamble(para)) {
      droppedAny = true;
      continue;
    }
    kept.push(para);
  }
  if (!droppedAny) return { text, droppedAny: false };
  return { text: kept.join("\n\n").trimStart(), droppedAny: true };
}
