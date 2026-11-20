import type { Api, Model, SimpleStreamOptions, StreamFunction } from "@earendil-works/pi-ai";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import { capOutput, MAX_OUTPUT_TOKENS } from "../src/output-cap.ts";

/** The catalog entry of a model, as the hook sees it: only the API and the output window matter here. */
const model = (api: Api, maxTokens: number) => ({ api, maxTokens }) as Model<Api>;

describe("the output limit of a request", () => {
  it("bounds a Responses request in its own field", () => {
    expect(
      capOutput(model("openai-responses", 128_000), { input: [], max_output_tokens: 128_000 }),
    ).toEqual({
      input: [],
      max_output_tokens: MAX_OUTPUT_TOKENS,
    });
  });

  it("adds no limit where the adapter left it out, as it does for Sign in with ChatGPT", () => {
    expect(
      capOutput(model("openai-responses", 128_000), { input: [], store: false }),
    ).toBeUndefined();
    expect(capOutput(model("openai-completions", 943_718), { messages: [] })).toBeUndefined();
  });

  it("bounds a request that asked for the model's whole window, as pi-durable's generations do", () => {
    expect(capOutput(model("openai-completions", 943_718), { max_tokens: 943_710 })).toEqual({
      max_tokens: MAX_OUTPUT_TOKENS,
    });
    expect(
      capOutput(model("openai-completions", 943_718), { max_completion_tokens: 943_718 }),
    ).toEqual({ max_completion_tokens: MAX_OUTPUT_TOKENS });
  });

  it("leaves a request that asked for less than the bound as it is", () => {
    expect(capOutput(model("openai-completions", 943_718), { max_tokens: 40 })).toBeUndefined();
  });

  it("leaves an API it does not know as it is", () => {
    expect(capOutput(model("anthropic-messages", 64_000), { max_tokens: 64_000 })).toBeUndefined();
    expect(capOutput(model("google-generative-ai", 64_000), {})).toBeUndefined();
  });
});

/** A model of pi-ai's catalog shape, served where pi-ai sends it. */
const served = <A extends Api>(api: A, provider: string, baseUrl: string): Model<A> => ({
  id: "gpt-test",
  name: "gpt-test",
  api,
  provider,
  baseUrl,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 943_718,
});

/** The body pi-ai's own adapter sends for one message, with the hook's bound applied as pi-durable applies it. */
async function sentBody<A extends Api>(
  stream: StreamFunction<A, SimpleStreamOptions>,
  model: Model<A>,
  apiKey: string,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  await stream(
    model,
    normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
    {
      apiKey,
      maxRetries: 0,
      onPayload: (payload, of) => capOutput(of, payload) ?? payload,
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        throw new Error("not sent");
      },
    },
  ).result();
  if (body === undefined) throw new Error("the adapter sent no request");
  return body;
}

describe("the output limit pi-ai's adapters send", () => {
  it("stays out of a Sign in with ChatGPT request, which rejects it", async () => {
    const body = await sentBody(
      responses,
      served("openai-responses", "openai", "https://api.openai.com/v1"),
      "chatgpt-access-token",
    );
    expect(body).not.toHaveProperty("max_output_tokens");
  });

  it("is bounded on an API key's Responses request", async () => {
    const body = await sentBody(
      responses,
      served("openai-responses", "openai", "https://api.openai.com/v1"),
      "sk-test",
    );
    expect(body.max_output_tokens).toBe(MAX_OUTPUT_TOKENS);
  });

  it("is bounded on an OpenRouter request", async () => {
    const body = await sentBody(
      completions,
      served("openai-completions", "openrouter", "https://openrouter.ai/api/v1"),
      "sk-or-test",
    );
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(MAX_OUTPUT_TOKENS);
  });
});
