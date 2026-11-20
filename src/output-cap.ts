import type { Api, Model } from "@earendil-works/pi-ai";
import { GenerationTask, hook } from "@earendil-works/pi-durable";

/**
 * The most a model may write in one answer: its reasoning and its reply together. pi-durable's request options carry
 * no output limit (`ConversationStreamOptions`), and pi-ai sends none unless asked, so a provider reserves the model's
 * whole output window for every request. OpenRouter reserves it against the key's credit: with deepseek-v4.1-flash's
 * 943,718 tokens, every call held about $1.10 and was refused with a 402 once less than that was left, though an answer
 * spends a few cents. 64k tokens is many times what a turn writes, and reserves under a tenth of that.
 */
export const MAX_OUTPUT_TOKENS = 65_536;

/** The request field each OpenAI-shaped API takes its output limit in. */
const LIMIT_FIELDS: Partial<Record<Api, readonly string[]>> = {
  "openai-completions": ["max_tokens", "max_completion_tokens"],
  "openai-responses": ["max_output_tokens"],
};

/**
 * The request body with an output limit, when the API takes one in its body and the request set none. A request that
 * set its own limit, and an API this does not know (Anthropic's requires one, and pi-ai always sends it), go as they are.
 */
export function capOutput(model: Model<Api>, payload: unknown): unknown {
  const fields = LIMIT_FIELDS[model.api];
  if (fields === undefined) return undefined;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const body = payload as Record<string, unknown>;
  if (fields.some((field) => body[field] !== undefined)) return undefined;
  const limit =
    model.maxTokens > 0 ? Math.min(model.maxTokens, MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
  return { ...body, [fields[0]!]: limit };
}

/** Every generation of a conversation that selects it leaves with an output limit. */
export const outputCapHooks = [
  hook(GenerationTask, {
    beforeProviderRequest: ({ model, payload }) => {
      const capped = capOutput(model, payload);
      return capped === undefined ? undefined : { payload: capped };
    },
  }),
];
