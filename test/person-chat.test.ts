import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { AgentDoc, Harness, MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { applyChatChange, chatName, createChat, isChat, PersonChat } from "../src/person-chat.ts";
import { MAX_BOT_LABEL_CHARACTERS } from "../src/bot-identity.ts";
import { Anchor, BACKGROUND, stopRunningSubagents, Subagents } from "../src/subagents.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };

/** A session whose model answers `answer`, serving `repo` when one is given. */
const chatSession = async (answer: string, repo?: string) => {
  const faux = fauxProvider();
  const asked: { role: string; text: string }[][] = [];
  const naming = (request: { messages: readonly { role: string; content: unknown }[] }) => {
    asked.push(request.messages.map(({ role, content }) => ({ role, text: String(content) })));
    return fauxAssistantMessage([fauxText(answer)]);
  };
  // Two answers are on hand: a chat the person cleared is named again by a later message, which asks the model once
  // more. Nothing asks for the second unless a clear did.
  faux.setResponses([naming, naming]);
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = createAgent({
    mainModel: model,
    ...(repo === undefined ? {} : { repo }),
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  return { harness, agent, asked };
};

describe("a chat a person starts in the repository's session", () => {
  it("is a conversation of its own, run by the main agent and owned by no task or work item", async () => {
    const { harness } = await chatSession("Retry the deploy");
    try {
      await harness.root(context);
      const chat = await harness.commit((tx) => createChat(tx), context);

      // A conversation of the session, which no task owns and no work item reports to.
      const record = await harness.commit((tx) => tx.conversation(chat.id), context);
      expect(record?.owner).toBeUndefined();
      expect(await harness.snapshot(PersonChat, chat.id, context)).toMatchObject({ chat: true });
      expect(await isChat(harness, chat.id, context)).toBe(true);
      expect(await isChat(harness, ROOT_CONVERSATION_ID, context)).toBe(false);

      // The same agent the main conversation runs: its own transcript, and the tools that turn a request into work.
      const main = await harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context);
      const own = await harness.snapshot(AgentDoc, chat.id, context);
      expect(main?.model).toEqual(model);
      expect(own?.model).toEqual(main?.model);
      expect(own?.tools).toEqual(main?.tools);
      expect(own?.extensions).toEqual(main?.extensions);
    } finally {
      await harness.close(context);
    }
  });

  it("is named after its first message once, and keeps the title its second message would not replace", async () => {
    const { harness, agent, asked } = await chatSession('"Retry the deploy."');
    try {
      await harness.root(context);
      const chat = await harness.commit((tx) => createChat(tx), context);

      await agent.personChats.name(harness, chat.id, "please retry the deploy twice", context);
      await drain(harness);
      expect(await harness.snapshot(PersonChat, chat.id, context)).toMatchObject({
        chat: true,
        title: "Retry the deploy",
      });
      expect(asked.at(0)?.[1]).toEqual({ role: "user", text: "please retry the deploy twice" });

      // A later message names no chat again, and the main conversation is never named by this task.
      await agent.personChats.name(harness, chat.id, "and make it back off", context);
      await agent.personChats.name(harness, ROOT_CONVERSATION_ID, "anything", context);
      await drain(harness);
      expect(asked).toHaveLength(1);
      const naming = await harness.commit(
        (tx) => tx.scanTasks({ kind: "app.name-chat" }, 10),
        context,
      );
      expect(naming.items).toHaveLength(1);
      expect(naming.items[0]?.conversationId).toBe(chat.id);
      expect(naming.items[0]?.state.status).toBe("terminal");
      expect(await harness.snapshot(PersonChat, ROOT_CONVERSATION_ID, context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("keeps the person's name over the agent's, and clearing it lets the agent name the chat again", async () => {
    const { harness, agent } = await chatSession('"Retry the deploy."');
    try {
      await harness.root(context);
      const chat = await harness.commit((tx) => createChat(tx), context);
      // The agent names the chat after its first message.
      await agent.personChats.name(harness, chat.id, "please retry the deploy twice", context);
      await drain(harness);
      const named = await harness.snapshot(PersonChat, chat.id, context);
      expect(named === undefined ? "" : chatName(named)).toBe("Retry the deploy");

      // The person's own name wins, and the agent is not asked for another one while it stands.
      await harness.commit(async (tx) => {
        applyChatChange(
          await tx.doc(PersonChat, chat.id),
          { kind: "rename", title: "  Deploys  " },
          1,
        );
      }, context);
      expect(chatName((await harness.snapshot(PersonChat, chat.id, context))!)).toBe("Deploys");
      await agent.personChats.name(harness, chat.id, "and keep the old logs", context);
      await drain(harness);
      expect(chatName((await harness.snapshot(PersonChat, chat.id, context))!)).toBe("Deploys");

      // Clearing the person's name leaves the chat unnamed: the next message names it again.
      await harness.commit(async (tx) => {
        applyChatChange(await tx.doc(PersonChat, chat.id), { kind: "rename", title: "" }, 2);
      }, context);
      const cleared = await harness.snapshot(PersonChat, chat.id, context);
      expect(cleared).toMatchObject({ chat: true });
      expect(cleared?.rename).toBeUndefined();
      expect(cleared?.title).toBeUndefined();
      expect(chatName(cleared!)).toBe("");
      await agent.personChats.name(harness, chat.id, "tidy the deploy", context);
      await drain(harness);
      expect(chatName((await harness.snapshot(PersonChat, chat.id, context))!)).toBe(
        "Retry the deploy",
      );

      // The two row attributes are attributes of the same document, and neither touches the conversation.
      await harness.commit(async (tx) => {
        const document = await tx.doc(PersonChat, chat.id);
        applyChatChange(document, { kind: "archive", archived: true }, 3);
        applyChatChange(document, { kind: "pin", pinned: true }, 4);
      }, context);
      expect(await harness.snapshot(PersonChat, chat.id, context)).toMatchObject({
        chat: true,
        archived: true,
        pinnedAt: 4,
      });
      await harness.commit(async (tx) => {
        const document = await tx.doc(PersonChat, chat.id);
        applyChatChange(document, { kind: "archive", archived: false }, 5);
        applyChatChange(document, { kind: "pin", pinned: false }, 6);
      }, context);
      const plain = await harness.snapshot(PersonChat, chat.id, context);
      expect(plain?.archived).toBeUndefined();
      expect(plain?.pinnedAt).toBeUndefined();
      // The name the agent gave stands, in the field the agent writes.
      expect(plain?.rename).toBeUndefined();
      expect(chatName(plain!)).toBe("Retry the deploy");

      // A label is the bot's role in a few words: trimmed and cut to its length, and taken away by empty words.
      await harness.commit(async (tx) => {
        applyChatChange(
          await tx.doc(PersonChat, chat.id),
          { kind: "label", label: `  Bookkeeper${" and more".repeat(10)}  ` },
          7,
        );
      }, context);
      const labelled = (await harness.snapshot(PersonChat, chat.id, context))!.label;
      expect(labelled).toBe(
        `Bookkeeper${" and more".repeat(10)}`.slice(0, MAX_BOT_LABEL_CHARACTERS),
      );
      await harness.commit(async (tx) => {
        applyChatChange(await tx.doc(PersonChat, chat.id), { kind: "label", label: "  " }, 8);
      }, context);
      expect((await harness.snapshot(PersonChat, chat.id, context))!.label).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("stops every subagent a chat started that is still running, and names its conversation", async () => {
    const { harness } = await chatSession("");
    try {
      await harness.root(context);
      const chat = await harness.commit((tx) => createChat(tx), context);
      const child = await harness.commit(async (tx) => {
        const anchor = await tx.createTask(Anchor, null, {
          ...BACKGROUND,
          conversationId: chat.id,
        });
        const conversation = await tx.createConversation({
          ownership: { kind: "task", taskId: anchor },
        });
        const { agents } = await tx.doc(Subagents, chat.id);
        agents.sa1 = {
          id: "sa1",
          label: "Tidy the chat",
          task: "tidy the chat",
          conversationId: conversation.id,
          sandboxId: "sandbox",
          reports: [],
          spawnedBy: anchor,
          lastProgressAt: 0,
          state: "running",
        };
        agents.sa2 = {
          ...agents.sa1,
          id: "sa2",
          conversationId: conversation.id,
          spawnedBy: anchor,
          state: "done",
          result: "tidied",
        };
        return conversation.id;
      }, context);

      expect(await harness.commit((tx) => stopRunningSubagents(tx, chat.id), context)).toEqual([
        child,
      ]);
      const { agents } = (await harness.snapshot(Subagents, chat.id, context))!;
      expect(agents.sa1?.state).toBe("stopped");
      // A subagent that had already finished is left as it was.
      expect(agents.sa2?.state).toBe("done");
      // Stopping them again changes nothing.
      expect(await harness.commit((tx) => stopRunningSubagents(tx, chat.id), context)).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("keeps no title when the model answers nothing, and the chat still exists", async () => {
    const { harness, agent } = await chatSession("   ");
    try {
      await harness.root(context);
      const chat = await harness.commit((tx) => createChat(tx), context);
      await agent.personChats.name(harness, chat.id, "please retry the deploy twice", context);
      await drain(harness);
      expect(await harness.snapshot(PersonChat, chat.id, context)).toMatchObject({ chat: true });
      expect(await isChat(harness, chat.id, context)).toBe(true);
    } finally {
      await harness.close(context);
    }
  });
});
