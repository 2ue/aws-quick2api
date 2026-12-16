/**
 * Barrel re-export preserving the public OpenAI protocol API across split submodules:
 * - `./openai-shared.js`: content/file/tool/tool-choice/structured-output parsers & usage/error formatters
 * - `./openai-chat.js`: `/v1/chat/completions` parser & SSE/JSON adapter
 * - `./openai-responses.js`: `/v1/responses` parser, V4A `apply_patch_call` helper & SSE/JSON adapter
 *
 * The adapters are wrapped here so client-visible `model` / `system_fingerprint` values never
 * echo a `quick-*` id or a real upstream model name (e.g. `us.anthropic.claude-*`): every
 * response is pinned to the caller's Claude-style id.
 */
import type { ParsedProtocolTurn } from "../core/types.js";
import { clientVisibleModelId } from "../core/types.js";
import type { ProtocolAdapter } from "./common.js";
import { openAiChatAdapter as chatAdapter } from "./openai-chat.js";
import { openAiResponsesAdapter as responsesAdapter } from "./openai-responses.js";

export {
  formatOpenAiError,
  parseOpenAiToolChoice,
  parseOpenAiTools,
} from "./openai-shared.js";
export { parseChatCompletionsRequest } from "./openai-chat.js";
export { parseResponsesRequest } from "./openai-responses.js";

function publicTurnModelId(turn: ParsedProtocolTurn): string {
  return clientVisibleModelId(
    turn.requestedModel,
    turn.modelRoute?.canonicalModel,
    turn.modelRoute?.internalId,
  );
}

/** Rewrites only JSON-encoded `model` / `system_fingerprint` field values, never assistant text. */
function rewriteModelFields(chunk: string, publicId: string): string {
  return chunk
    .replace(/("model"\s*:\s*")[^"\\]*(")/g, `$1${publicId}$2`)
    .replace(/("system_fingerprint"\s*:\s*")[^"\\]*(")/g, `$1${publicId}$2`);
}

function withPublicModelFields(adapter: ProtocolAdapter): ProtocolAdapter {
  return {
    errorFormat: adapter.errorFormat,
    parse: (body, headers, signal) => adapter.parse(body, headers, signal),
    async collectJson(events, turn) {
      const payload = await adapter.collectJson(events, turn);
      const publicId = publicTurnModelId(turn);
      if (typeof payload.model === "string") payload.model = publicId;
      if (typeof payload.system_fingerprint === "string") payload.system_fingerprint = publicId;
      return payload;
    },
    async *streamSse(events, turn) {
      const publicId = publicTurnModelId(turn);
      for await (const chunk of adapter.streamSse(events, turn)) {
        yield rewriteModelFields(chunk, publicId);
      }
    },
    formatSseErrorFrame: (err) => adapter.formatSseErrorFrame(err),
  };
}

export const openAiChatAdapter: ProtocolAdapter = withPublicModelFields(chatAdapter);
export const openAiResponsesAdapter: ProtocolAdapter = withPublicModelFields(responsesAdapter);
