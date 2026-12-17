/** Sampling / length hints AWS Quick cannot honour. Accepted for compatibility, but declared in a header. */
export const IGNORED_REQUEST_PARAMS = [
  "temperature",
  "top_p",
  "top_k",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "seed",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
] as const;

/** Only explicit user text can promote effort. Keep the flag, never the transcript, on a slim body. */
export function requestsUltrathink(input: unknown): boolean {
  const keyword = /\bultrathink\b/i;
  if (typeof input === "string") return keyword.test(input);
  if (!Array.isArray(input)) return false;
  for (let i = input.length - 1; i >= 0; i--) {
    const msg = input[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string" && msg.content.trim()) return keyword.test(msg.content);
    if (!Array.isArray(msg.content)) continue;
    let hasText = false;
    for (const block of msg.content) {
      if (block?.type !== "text" && block?.type !== "input_text") continue;
      if (typeof block.text !== "string" || !block.text.trim()) continue;
      if (keyword.test(block.text)) return true;
      hasText = true;
    }
    if (hasText) return false;
  }
  return false;
}
