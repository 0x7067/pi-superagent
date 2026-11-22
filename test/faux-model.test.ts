import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { admitPrompt } from "../src/prompt-identity.ts";
import { describe, expect, it } from "vitest";
import { decideApproval, type ParkedApproval, parkedApprovals } from "../src/approvals.ts";
import { createAgent } from "../src/chat.ts";
import { fauxModels } from "../src/faux-model.ts";
import { ownReplies } from "../src/reply.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;

/** The conversation's parked calls once there is one, looking again at each commit. */
async function parkedIn(harness: Harness, id: ConversationId): Promise<ParkedApproval[]> {
  for (;;) {
    const next = new Promise<void>((resolve) => {
      const observation = harness.observeCommits({
        advance: () => {
          observation.detach();
          resolve();
        },
        end: () => resolve(),
      });
    });
    const parked = await harness.commit((tx) => parkedApprovals(tx, id), context);
    if (parked.length > 0) return parked;
    await next;
  }
}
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

  it("asks the main agent's question on a card, and replies with the person's answer", async () => {
    let harness: Harness | undefined;
    const agent = createAgent({
      mainModel: model,
      workerModel: model,
      harness: () => harness,
      models: fauxModels(),
    });
    harness = await Harness.open(new MemoryStorage(), agent.options, context);
    const root = await harness.root(context);
    const submission = await admitPrompt(
      harness,
      root,
      { content: "[Alice]\nAsk me which branch to use", requestId: "turn-1" },
      "alice@example.com",
      context,
    );
    // The run waits on the question, holding nothing, until the person answers.
    const parked = await parkedIn(harness, root.id);
    expect(parked.map(({ card }) => [card.kind, card.title])).toEqual([
      ["question", "which branch to use"],
    ]);
    const delivered = await harness.commit(
      (tx) =>
        decideApproval(tx, {
          taskId: parked[0]!.taskId,
          decision: "allow",
          by: "Alice",
          body: "main",
          now: 0,
        }),
      context,
    );
    expect(delivered).toBe("delivered");
    await drain(harness);
    const settled = await harness.commit((tx) => tx.submission(submission), context);
    expect(settled?.status).toBe("done");
    const page = await harness.commit(
      (tx) => tx.scanEntries({ conversationId: 1 as ConversationId }, 200),
      context,
    );
    expect(ownReplies(page.items.toReversed()).map((reply) => reply.text)).toEqual([
      "Faux reply to the answer: The person answered: main",
    ]);
    await harness.close(context);
  });
});
