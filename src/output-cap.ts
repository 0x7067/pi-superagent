import type { Api, Model } from "@earendil-works/pi-ai";
import { GenerationTask, hook } from "@earendil-works/pi-durable";

/**
 * The most a model may write in one answer: its reasoning and its reply together. pi-durable asks for the model's whole
 * output window on every request, and a provider reserves that window: OpenRouter reserves it against the key's credit,
 * so with deepseek-v4.1-flash's 943,718 tokens every call held about $1.10 and was refused with a 402 once less than
 * that was left, though an answer spends cents. pi-durable's request options carry no output limit
 * (`ConversationStreamOptions`), so the bound is set on the request body. 64k tokens is many times what a turn writes,
 * and reserves under a tenth of that.
 */
export const MAX_OUTPUT_TOKENS = 65_536;

/** The request field each OpenAI-shaped API takes its output limit in. */
const LIMIT_FIELDS: Partial<Record<Api, readonly string[]>> = {
  "openai-completions": ["max_tokens", "max_completion_tokens"],
  "openai-responses": ["max_output_tokens"],
};

/**
 * The request body with its output limit bounded: the limit it asked for, or the model's window when it asked for none,
 * and never more than `MAX_OUTPUT_TOKENS`. A request that asked for less (a title asks for 40) keeps its own; an API this
 * does not know goes as it is.
 */
export function capOutput(model: Model<Api>, payload: unknown): unknown {
  const fields = LIMIT_FIELDS[model.api];
  if (fields === undefined) return undefined;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const body = payload as Record<string, unknown>;
  const field = fields.find((name) => typeof body[name] === "number") ?? fields[0]!;
  const asked = body[field];
  const window = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
  const limit = Math.min(typeof asked === "number" ? asked : window, MAX_OUTPUT_TOKENS);
  return asked === limit ? undefined : { ...body, [field]: limit };
}

/**
 * Every generation of a conversation that selects it leaves with an output limit. Each agent a conversation is given
 * carries it: the `chat` extension (main conversation, chats), the `coding` one (workers, subagents) and the history
 * search's own.
 */
export const outputCapHooks = [
  hook(GenerationTask, {
    beforeProviderRequest: ({ model, payload }) => {
      const capped = capOutput(model, payload);
      return capped === undefined ? undefined : { payload: capped };
    },
  }),
];
