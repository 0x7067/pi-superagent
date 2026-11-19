import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { AgentDoc, Harness, MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { createChat, isChat, PersonChat } from "../src/person-chat.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };

/** A session whose model answers `answer`, serving `repo` when one is given. */
const chatSession = async (answer: string, repo?: string) => {
  const faux = fauxProvider();
  const asked: { role: string; text: string }[][] = [];
  faux.setResponses([
    (request) => {
      asked.push(request.messages.map(({ role, content }) => ({ role, text: String(content) })));
      return fauxAssistantMessage([fauxText(answer)]);
    },
  ]);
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
