import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { capOutput, MAX_OUTPUT_TOKENS } from "../src/output-cap.ts";

/** The catalog entry of a model, as the hook sees it: only the API and the output window matter here. */
const model = (api: Api, maxTokens: number) => ({ api, maxTokens }) as Model<Api>;

describe("the output limit of a request", () => {
  it("bounds a chat-completions request that names no limit, as OpenRouter's DeepSeek ones did", () => {
    expect(
      capOutput(model("openai-completions", 943_718), { model: "deepseek", messages: [] }),
    ).toEqual({
      model: "deepseek",
      messages: [],
      max_tokens: MAX_OUTPUT_TOKENS,
    });
  });

  it("keeps a model's own window when it is smaller than the bound", () => {
    expect(capOutput(model("openai-completions", 8_192), {})).toEqual({ max_tokens: 8_192 });
  });

  it("bounds a Responses request in its own field", () => {
    expect(capOutput(model("openai-responses", 128_000), { input: [] })).toEqual({
      input: [],
      max_output_tokens: MAX_OUTPUT_TOKENS,
    });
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
