import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { createChat } from "../src/person-chat.ts";
import { admitPrompt } from "../src/prompt-identity.ts";
import { Anchor, SandboxAssignment } from "../src/subagents.ts";
import { uniqueName } from "./names.ts";
import { env } from "./worker-bindings.ts";

const model = { provider: "faux", modelId: "faux-1" };

it("closes only the named chat, retains its transcript, and requires explicit permission to delete", async () => {
  const queued: number[] = [];
  const closed: number[] = [];
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const agent = createAgent({
    mainModel: model,
    conversations: {
      queueDeletion: async (id) => {
        queued.push(id);
      },
      // The session closes the chat's browser screen here.
      closed: async (id) => {
        closed.push(id);
      },
    },
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  try {
    const root = await harness.root(context);
    const [target, unrelated] = await harness.commit(async (tx) => {
      const task = await tx.createTask(Anchor, null, {
        ownership: { kind: "conversation" },
        conversationId: root.id,
      });
      const a = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
      const b = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
      await tx.appendEntry(a.id, { kind: "app.test-entry", data: "target history" });
      return [a.id, b.id];
    }, context);
    await harness.waitForIdle(context);
    const ask = async (
      words: string,
      action: "close" | "delete",
      id: number,
      by: string | undefined = "kim",
    ) => {
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("conversation_manage", { conversationId: id, action })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Done with the request.")]),
      ]);
      const admitted = await admitPrompt(
        harness,
        root,
        { content: `[kim]\n${words}`, requestId: `request-${words}` },
        by,
        context,
      );
      const submission = await harness.submission(admitted, context);
      if (submission === undefined) throw new Error("No admitted request");
      await submission.wait(context);
      const entries = await root.entries({ order: "descending" }, 10, undefined, context);
      return JSON.stringify(entries.items.find((entry) => entry.kind === "pi.tool-result")?.model);
    };
    expect(await ask(`Delete chat ${target}`, "delete", target)).toContain("Close this chat first");
    expect(await ask(`Close chat ${target} only if CI passes`, "close", target)).toContain(
      "Confirm the target",
    );
    expect(
      await ask(`Close chat ${target}, leave ${unrelated} alone`, "close", unrelated),
    ).toContain(`Your request identifies chat ${target}`);
    expect(await ask(`Close chat ${target}`, "close", target)).toContain(
      "Its transcript is still readable",
    );
    // The named chat is history now, its screen closed, and the other one is untouched.
    expect(closed).toEqual([target]);
    expect((await harness.snapshot(SandboxAssignment, target, context))?.historical).toBe(true);
    expect((await harness.snapshot(SandboxAssignment, unrelated, context))?.historical).not.toBe(
      true,
    );
    const history = await (
      await harness.conversation(target, context)
    )?.entries({}, 5, undefined, context);
    expect(history?.items[0]?.data).toBe("target history");
    expect(await ask(`Close chat ${target} please`, "delete", target)).toContain(
      "To confirm permanent deletion",
    );
    expect(await ask("Delete chat 1", "delete", 1)).toContain(
      "main chat cannot be closed or deleted",
    );
    expect(await ask(`Delete chat ${target}.`, "delete", target)).toContain(
      "Queued permanent deletion",
    );

    for (const forkFirst of [true, false]) {
      const { parent, entry, anchor } = await harness.commit(async (tx) => {
        const parent = await createChat(tx);
        const entry = await tx.appendEntry(parent.id, {
          kind: "app.test-entry",
          data: "fork point",
        });
        const anchor = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          conversationId: root.id,
        });
        return { parent: parent.id, entry: entry.id, anchor };
      }, context);
      const { child, first } = await harness.commit(async (tx) => {
        const ownedTask = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          conversationId: parent,
        });
        const forkChat = () =>
          tx.forkConversation(parent, entry, { ownership: { kind: "task", taskId: anchor } });
        const ownChat = () =>
          tx.createConversation({ ownership: { kind: "task", taskId: ownedTask } });
        const [createFirst, createSecond] = forkFirst ? [forkChat, ownChat] : [ownChat, forkChat];
        const first = await createFirst();
        const second = await createSecond();
        return { child: (forkFirst ? second : first).id, first: first.id };
      }, context);
      expect(await ask(`Close chat ${parent}`, "close", parent)).toContain(
        `Conversation ${child} depends on this chat`,
      );
      expect(await ask(`Delete chat ${parent}`, "delete", parent)).toContain(
        `Conversation ${first} depends on this chat`,
      );
    }
    expect(closed).toEqual([target]);
    expect(queued).toEqual([target]);
  } finally {
    await harness.close(context);
  }
});

it("offline deletion keeps a surviving fork and leaves the main chat and unrelated transcript after reopening", async () => {
  await runInDurableObject(
    env.SESSIONS.getByName(uniqueName("strict-delete")),
    async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const agent = createAgent();
      const first = await Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        agent.options,
        context,
      );
      let ids: readonly [ConversationId, ConversationId, ConversationId, ConversationId];
      try {
        const root = await first.root(context);
        const scope = await first.commit(async (tx) => {
          const task = await tx.createTask(Anchor, null, {
            ownership: { kind: "conversation" },
            conversationId: root.id,
          });
          const own = { ownership: { kind: "task", taskId: task } } as const;
          const parent = await tx.createConversation(own);
          const single = await tx.createConversation(own);
          const other = await tx.createConversation(own);
          const entry = await tx.appendEntry(parent.id, {
            kind: "app.test-entry",
            data: "inherited history",
          });
          await tx.appendEntry(single.id, { kind: "app.test-entry", data: "gone after restart" });
          await tx.appendEntry(other.id, { kind: "app.test-entry", data: "unrelated history" });
          return { parent: parent.id, single: single.id, other: other.id, entry: entry.id, own };
        }, context);
        const fork = await first.commit(
          (tx) => tx.forkConversation(scope.parent, scope.entry, scope.own),
          context,
        );
        ids = [scope.parent, fork.id, scope.single, scope.other];
        await first.waitForIdle(context);
      } finally {
        await first.close(context);
      }
      const [parent, fork, single, other] = ids;
      const reopened = await openDurableObjectSqliteStorage(state.storage);
      const result = await reopened.removeConversationsBeforeOpen([1, parent, single], "exact");
      expect((await reopened.removeConversationsBeforeOpen([single], "exact")).deleted).toEqual([]);
      expect(result.deleted).toEqual([single]);
      expect(result.kept.map(({ id }) => id)).toEqual([1, parent]);
      const second = await Harness.open(reopened, agent.options, context);
      try {
        expect((await second.root(context)).id).toBe(1);
        expect(await second.conversation(single, context)).toBeUndefined();
        const read = async (id: ConversationId) =>
          (await (await second.conversation(id, context))?.entries({}, 5, undefined, context))
            ?.items[0]?.data;
        expect(await read(fork)).toBe("inherited history");
        expect(await read(other)).toBe("unrelated history");
        const next = await second.createConversation({ ownership: { kind: "ownerless" } }, context);
        expect(next.id).toBeGreaterThan(Math.max(parent, fork, single, other));
      } finally {
        await second.close(context);
      }
    },
  );
});
