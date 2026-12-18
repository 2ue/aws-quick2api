/** Public OpenAI protocol exports. Adapters echo the exact requested model ID. */
import { openAiChatAdapter } from "./openai-chat.js";
import { openAiResponsesAdapter } from "./openai-responses.js";

export {
  formatOpenAiError,
  parseOpenAiToolChoice,
  parseOpenAiTools,
} from "./openai-shared.js";
export { parseChatCompletionsRequest } from "./openai-chat.js";
export { parseResponsesRequest } from "./openai-responses.js";

export { openAiChatAdapter, openAiResponsesAdapter };
