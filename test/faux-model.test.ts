import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { fauxModels } from "../src/faux-model.ts";
import { ownReplies } from "../src/reply.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "reply" } as const;

describe("the scripted model a verification deployment runs", () => {
  it("replies to every message through the reply tool, however many turns there are", async () => {
    let harness: Harness | undefined;
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      harness: () => harness,
      models: fauxModels(),
    });
    harness = await Harness.open(new MemoryStorage(), agent.options, context);
    const root = await harness.root(context);
    for (const content of ["First question", "Second question"]) {
      const settled = await (await root.submit({ type: "input", content }, context)).wait(context);
      expect(settled.status).toBe("done");
    }
    const page = await harness.commit(
      (tx) => tx.scanEntries({ conversationId: 1 as ConversationId }, 200),
      context,
    );
    expect(ownReplies(page.items.toReversed()).map((reply) => reply.text)).toEqual([
      "Faux reply to: First question",
      "Faux reply to: Second question",
    ]);
    await harness.close(context);
  });
});
