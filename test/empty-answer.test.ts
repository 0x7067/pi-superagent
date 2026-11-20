import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { obj } from "@earendil-works/pi-schema";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { EMPTY_ANSWER_NUDGE, emptyAnswerHooks } from "../src/empty-answer.ts";

const context = BACKGROUND_CONTEXT;

/** A tool that does nothing, so a step of the model can be a tool round. */
const look: ToolRegistration = {
  name: "look",
  description: "Look around.",
  parameters: obj({}),
  replay: "safe",
  execute: async () => ({ output: [{ type: "text", text: "Nothing here." }] }),
};

/** A conversation with the nudge installed, whose model answers `steps` in order; what it was asked is recorded. */
async function open(steps: ReturnType<typeof fauxAssistantMessage>[]) {
  const faux = fauxProvider();
  const asked: string[] = [];
  faux.setResponses(
    steps.map((step): FauxResponseStep => (request) => {
      const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
      asked.push(typeof last.content === "string" ? last.content : textOf(last));
      return step;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const extension = defineExtension({ name: "nudge", hooks: emptyAnswerHooks, tools: [look] });
  const registry = createRegistry();
  registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context);
  await root.configure(
    { model: { provider: "faux", modelId: "faux-1" }, extensions: [extension], tools: [look] },
    context,
  );
  return { harness, root, asked };
}

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

const thinkingOnly = () =>
  fauxAssistantMessage([fauxThinking("Let me use the read tool directly.")]);

describe("an answer with nothing for the person", () => {
  it("is asked once to answer, and the person reads the answer that follows", async () => {
    const world = await open([
      thinkingOnly(),
      fauxAssistantMessage([fauxText("The plan says to ship.")]),
    ]);
    const settled = await (
      await world.root.submit({ type: "input", content: "What does the plan say?" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(world.asked).toEqual(["What does the plan say?", EMPTY_ANSWER_NUDGE]);
    if (settled.status !== "done" || settled.type !== "input") throw new Error("not answered");
    const answer = await world.harness.commit((tx) => tx.entry(settled.answer), context);
    expect(textOf(answer!.model![0]! as Message)).toBe("The plan says to ship.");
    await world.harness.close(context);
  });

  it("ends the run after one nudge when the model still says nothing", async () => {
    const world = await open([
      thinkingOnly(),
      thinkingOnly(),
      fauxAssistantMessage([fauxText("unused")]),
    ]);
    const settled = await (
      await world.root.submit({ type: "input", content: "Hello?" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(world.asked).toEqual(["Hello?", EMPTY_ANSWER_NUDGE]);
    await world.harness.close(context);
  });

  it("is not asked again later in the run, after more tool rounds than one page of entries holds", async () => {
    // Eleven tool rounds after the nudge write 22 entries, more than a 20-entry page, before the second empty answer.
    const rounds = Array.from({ length: 11 }, () =>
      fauxAssistantMessage([fauxToolCall("look", {})], { stopReason: "toolUse" }),
    );
    const world = await open([
      thinkingOnly(),
      ...rounds,
      thinkingOnly(),
      fauxAssistantMessage([fauxText("unused")]),
    ]);
    const settled = await (
      await world.root.submit({ type: "input", content: "Hello?" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(world.asked.filter((text) => text === EMPTY_ANSWER_NUDGE)).toHaveLength(1);
    expect(world.asked).toHaveLength(13);
    await world.harness.close(context);
  });

  it("leaves an answer with words alone", async () => {
    const world = await open([fauxAssistantMessage([fauxThinking("Easy."), fauxText("Hi.")])]);
    await (await world.root.submit({ type: "input", content: "Hello" }, context)).wait(context);
    expect(world.asked).toEqual(["Hello"]);
    await world.harness.close(context);
  });
});
