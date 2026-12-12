import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { Harness, InboxDoc, LiveDoc, MemoryStorage, type TaskId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { restoredDraft } from "../src/client/stopped-draft.ts";
import { quotedReply } from "../src/client/quote.ts";
import { promptContent } from "../src/protocol.ts";
import { rowFailed } from "../src/row-failure.ts";
import { DeliverScheduledInstruction } from "../src/schedule.ts";
import { admitHumanInput } from "../src/human-input.ts";
import { nextReturn, acknowledgeReturn } from "../src/returned.ts";
import { stopChatTurn } from "../src/session/stop.ts";
import { Subagents } from "../src/subagents.ts";
import { PNG_IMAGE } from "./images.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };

/** A session whose model waits until the request is aborted, so a turn can be stopped mid-step. */
const hangingSession = async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 8 }, () => async (_context, options) => {
      calls += 1;
      if (calls >= 1) entered.resolve();
      const signal = options?.signal;
      const stopped = await new Promise<boolean>((resolve) => {
        if (signal?.aborted === true) {
          resolve(true);
          return;
        }
        signal?.addEventListener("abort", () => resolve(true), { once: true });
        void release.promise.then(() => resolve(signal?.aborted === true));
      });
      return stopped
        ? fauxAssistantMessage([fauxText("stopped")], {
            stopReason: "aborted",
            errorMessage: "Request was aborted",
          })
        : fauxAssistantMessage([fauxText("should not land")]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = createAgent({ mainModel: model });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  return { harness, entered, release };
};

// Approved stop spec: the turn ends aborted, that chat's subagents stop, routines stay queued, and the person's waiting messages come back unsent.
describe("Stop a working bot from its chat", () => {
  it("ends the turn aborted, stops that chat's subagents, leaves a routine queued, and returns the person's waiting messages", async () => {
    const { harness, entered, release } = await hangingSession();
    try {
      const root = await harness.root(context);
      await root.configure({ model }, context);
      const child = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      await child.configure({ model }, context);
      const routineId = await harness.commit(async (tx) => {
        const { agents } = await tx.doc(Subagents, root.id);
        agents.worker = {
          id: "worker",
          label: "Worker",
          task: "Check the deploy",
          conversationId: child.id,
          sandboxId: "",
          reports: [],
          spawnedBy: 1 as TaskId,
          lastProgressAt: 0,
          state: "running",
        };
        return tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "routine-1",
            conversationId: root.id,
            instruction: "Check the deploy",
            runAt: 9_999_999_999_999,
          },
          {
            ownership: { kind: "conversation" },
            conversationId: root.id,
            background: true,
          },
        );
      }, context);

      const running = await root.submit({ type: "input", content: "Run the work" }, context);
      await child.submit({ type: "input", content: "Check the deploy" }, context);
      await entered.promise;
      const images = [{ type: "image/png" as const, data: PNG_IMAGE }];
      const submit = (person: string, text: string) =>
        admitHumanInput(
          harness,
          root,
          { requestId: person, content: promptContent("[kim]\n" + text, images) },
          person,
          context,
          "kim",
          person,
        );
      const kim = await submit("kim", "Please look");
      await submit("lee", "My message");
      await root.submit(
        {
          type: "input",
          content: "Check the deploy",
          whenBusy: "followUp",
          requestId: "schedule:check",
        },
        context,
      );
      await root.submit(
        {
          type: "input",
          content: "A webhook fired",
          whenBusy: "followUp",
          requestId: "trigger:evt-1",
        },
        context,
      );

      const taskId = (await harness.snapshot(LiveDoc, root.id, context))!.run!.taskId;
      await expect(stopChatTurn(harness, root.id, taskId + 1)).rejects.toThrow("already ended");
      expect(await nextReturn(harness, root.id, "kim")).toBeUndefined();
      await stopChatTurn(harness, root.id, taskId);
      expect(await nextReturn(harness, root.id, "kim")).toEqual({
        id: kim.id,
        text: "Please look",
        images,
      });
      await expect(stopChatTurn(harness, root.id, taskId)).rejects.toThrow("already ended");
      expect((await nextReturn(harness, root.id, "kim"))?.text).toBe("Please look");
      await harness.commit((tx) => acknowledgeReturn(tx, root.id, "kim", kim.id), context);
      expect(await nextReturn(harness, root.id, "kim")).toBeUndefined();
      expect((await nextReturn(harness, root.id, "lee"))?.text).toBe("My message");
      const live = await harness.snapshot(LiveDoc, root.id, context);
      expect(live?.runFailure?.reason).toBe("aborted");
      expect(rowFailed(live)).toBe(false);
      const agents = await harness.snapshot(Subagents, root.id, context);
      expect(agents?.agents.worker?.state).toBe("stopped");
      const childLive = await harness.snapshot(LiveDoc, child.id, context);
      expect(childLive?.run?.taskId).toBeUndefined();
      const left = await harness.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, root.id);
        const requestIds: string[] = [];
        for (const item of inbox.items) {
          requestIds.push((await tx.submission(item.id))?.requestId ?? "");
        }
        return {
          requestIds,
          routine: (await tx.task(routineId))?.state.status,
        };
      }, context);
      expect(left.requestIds).toEqual(["schedule:check", "trigger:evt-1"]);
      expect(left.routine).not.toBe("terminal");
      await running.wait(context).catch(() => undefined);
    } finally {
      release.resolve();
      await harness.close(context);
    }
  });

  it("restores one quoted waiting message as a quote, and keeps several messages as words", () => {
    const quote = quotedReply(
      { author: "Agent", text: "The export ran out of room" },
      "I'll add the cleanup",
    );
    expect(restoredDraft([{ text: quote, images: [] }])).toEqual({
      text: "I'll add the cleanup",
      quoteAuthor: "Agent",
      quoteText: "The export ran out of room",
      images: [],
    });
    expect(
      restoredDraft([
        { text: "First note", images: [] },
        { text: "Second note", images: [] },
      ]),
    ).toEqual({
      text: "First note\n\nSecond note",
      quoteAuthor: "",
      quoteText: "",
      images: [],
    });
  });
});
