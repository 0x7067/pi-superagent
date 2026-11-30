import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  type Conversation,
  type ConversationId,
  Harness,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { HANDOFF_PREFIX, MAX_HOPS, MAX_MESSAGES_PER_RUN } from "../src/handoff.ts";
import {
  createChat,
  listConfiguredChatIds,
  listContactableBots,
  PersonChat,
} from "../src/person-chat.ts";
import { BOT_PICTURES } from "../src/bot-identity.ts";
import { crashable } from "./crash.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

type Route = (last: {
  readonly role: string;
  readonly text: string;
}) => ReturnType<typeof fauxAssistantMessage>;

/** A workspace of two bots, the main conversation and a chat named Research, whose model answers by `route`. */
async function openWorkspace(route: Route, storage: Storage = new MemoryStorage(), seed = true) {
  const faux = fauxProvider();
  const step: FauxResponseStep = (request) => {
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    return route({ role: last.role, text: textOf(last) });
  };
  faux.setResponses(Array.from({ length: 40 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const agent = createAgent({ mainModel: model, workerModel: model, harness: () => harness });
  harness = await Harness.open(storage, { ...agent.options, models }, context);
  const root = await harness.root(context);
  if (!seed) return { harness, root, chat: undefined };
  const chat = (await harness.conversation(
    await harness.commit(async (tx) => {
      const record = await createChat(tx);
      (await tx.doc(PersonChat, record.id)).rename = "Research";
      return record.id;
    }, context),
    context,
  ))!;
  return { harness, root, chat };
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

/** Every message a conversation's model saw from a person or a bot, oldest first. */
async function inputs(harness: Harness, conversation: Conversation): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: conversation.id }, 100),
    context,
  );
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
}

const send = (to: number, message: string) =>
  fauxAssistantMessage([fauxToolCall("message_bot", { to, message })], { stopReason: "toolUse" });
const answer = (words: string) => fauxAssistantMessage([fauxText(words)]);
const create = (name: string, job: string, picture?: string) =>
  fauxAssistantMessage(
    [fauxToolCall("create_bot", { name, job, ...(picture === undefined ? {} : { picture }) })],
    { stopReason: "toolUse" },
  );

/** The bots a person keeps besides Main, by name. */
async function botsNamed(harness: Harness, name: string) {
  return (await listContactableBots(harness, context)).filter((bot) => bot.name === name);
}

describe("a handoff between bots", () => {
  it("keeps archived chats and groups configured while offering only active individual recipients", async () => {
    const { harness, root, chat } = await openWorkspace(() => answer("Ready."));
    try {
      const [archived, group] = await harness.commit(async (tx) => {
        const archived = await createChat(tx, { name: "Archived bot" });
        (await tx.doc(PersonChat, archived.id)).archived = true;
        const group = await createChat(tx, { name: "Group", members: [root.id, chat!.id] });
        await tx.createConversation({ ownership: { kind: "ownerless" } });
        return [archived.id, group.id];
      }, context);
      expect((await listContactableBots(harness, context)).map(({ id }) => id)).toEqual([
        root.id,
        chat!.id,
      ]);
      expect(await listConfiguredChatIds(harness, context)).toEqual([
        root.id,
        chat!.id,
        archived,
        group,
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("wakes the other bot with the request, says who sent it, and lets it answer back", async () => {
    let chatId = 0;
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Ask Research"))
        return send(chatId, "Find three papers on durable agents.");
      if (role === "user" && text.startsWith(`${HANDOFF_PREFIX} Main`))
        return send(1, "Here are three papers.");
      if (role === "toolResult" && text.startsWith("Sent to")) return answer("Handed off.");
      return answer("Thanks.");
    });
    chatId = world.chat!.id;
    await say(world.root, "Ask Research for papers on durable agents.");
    await drain(world.harness);

    const toChat = await inputs(world.harness, world.chat!);
    expect(toChat).toEqual([
      `${HANDOFF_PREFIX} Main · id 1 · hop 1]\nFind three papers on durable agents.`,
    ]);
    const toMain = await inputs(world.harness, world.root);
    expect(toMain.at(-1)).toBe(
      `${HANDOFF_PREFIX} Research · id ${chatId} · hop 2]\nHere are three papers.`,
    );
    await world.harness.close(context);
  });

  it(`stops a request that two bots keep handing back after ${MAX_HOPS} hops`, async () => {
    let chatId = 0;
    const refusals: string[] = [];
    const world = await openWorkspace(({ role, text }) => {
      // Two bots that always hand the request back: only the bound ends it.
      if (role === "user" && text.includes("Start")) return send(chatId, "Ping.");
      if (role === "user" && text.startsWith(`${HANDOFF_PREFIX} Main`)) return send(1, "Pong.");
      if (role === "user" && text.startsWith(`${HANDOFF_PREFIX} Research`))
        return send(chatId, "Ping.");
      if (role === "toolResult" && text.startsWith("Not sent")) refusals.push(text);
      return answer("Done.");
    });
    chatId = world.chat!.id;
    await say(world.root, "Start.");
    await drain(world.harness);

    const hops = [
      ...(await inputs(world.harness, world.chat!)),
      ...(await inputs(world.harness, world.root)),
    ].flatMap((text) => /· hop (\d+)\]/u.exec(text)?.[1] ?? []);
    expect(hops.map(Number).toSorted()).toEqual([1, 2, 3]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain(`already passed through ${MAX_HOPS} bots`);
    await world.harness.close(context);
  });

  it("refuses a bot that is not there, and the bot itself", async () => {
    const results: string[] = [];
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Ask nobody")) return send(99, "Hello?");
      if (role === "user" && text.includes("Ask yourself")) return send(1, "Hello?");
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    await say(world.root, "Ask nobody.");
    await say(world.root, "Ask yourself.");
    expect(results).toEqual([
      "Not sent: no bot has id 99. bots lists the ones there are.",
      "Not sent: that is you.",
    ]);
    await world.harness.close(context);
  });

  it(`sends at most ${MAX_MESSAGES_PER_RUN} messages in one turn, however many tool rounds it takes`, async () => {
    let chatId = 0;
    const results: string[] = [];
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Keep asking")) return send(chatId, "Anything?");
      if (role === "toolResult" && text.startsWith("Sent to")) {
        results.push(text);
        return send(chatId, "Anything?");
      }
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    chatId = world.chat!.id;
    await say(world.root, "Keep asking Research.");
    expect(results.filter((each) => each.startsWith("Sent to"))).toHaveLength(MAX_MESSAGES_PER_RUN);
    expect(results.at(-1)).toMatch(/^Not sent: /u);
    // A new turn starts the count over.
    await say(world.root, "Keep asking Research again.");
    expect(results.filter((each) => each.startsWith("Sent to"))).toHaveLength(
      2 * MAX_MESSAGES_PER_RUN,
    );
    await world.harness.close(context);
  });
});

describe("a bot that creates a focused bot", () => {
  it("makes a bot of its own with the name and picture it chose, and hands it the job", async () => {
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Make a bot"))
        return create("Invoices", "Chase the overdue invoices every Monday.", "📈");
      if (role === "toolResult" && text.startsWith("Created")) return answer("Invoices has it.");
      return answer("On it.");
    });
    await say(world.root, "Make a bot that chases invoices.");
    await drain(world.harness);

    const [made, ...others] = await botsNamed(world.harness, "Invoices");
    expect(others).toEqual([]);
    expect(made).toMatchObject({ name: "Invoices", picture: "📈" });
    // A bot a person keeps, like one they made: ownerless, marked as a chat, running the agent every chat runs.
    const record = await world.harness.commit((tx) => tx.conversation(made!.id), context);
    expect(record?.owner).toBeUndefined();
    expect(await world.harness.snapshot(PersonChat, made!.id, context)).toMatchObject({
      chat: true,
      rename: "Invoices",
      picture: "📈",
    });
    const own = await world.harness.snapshot(AgentDoc, made!.id, context);
    const chat = await world.harness.snapshot(AgentDoc, world.chat!.id, context);
    expect(own?.tools).toEqual(chat?.tools);
    // Its first message is the job, as a handoff from the bot that made it.
    const [first, ...rest] = await inputs(
      world.harness,
      (await world.harness.conversation(made!.id, context))!,
    );
    expect(rest).toEqual([]);
    expect(first?.startsWith(`${HANDOFF_PREFIX} Main · id 1 · hop 1]\n`)).toBe(true);
    expect(first).toContain("Chase the overdue invoices every Monday.");
    await world.harness.close(context);
  });

  it("gives a bot made without a picture one of its own", async () => {
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Make a bot")) return create("Reader", "Read the news.");
      return answer("Done.");
    });
    await say(world.root, "Make a bot that reads.");
    await drain(world.harness);
    const [made] = await botsNamed(world.harness, "Reader");
    expect(BOT_PICTURES).toContain(made?.picture);
    await world.harness.close(context);
  });

  it("makes one bot for one call, when the host dies after making it and before the job reached it", async () => {
    let made: ConversationId | undefined;
    const route: Route = ({ role, text }) => {
      if (role === "user" && text.includes("Make a bot"))
        return create("Invoices", "Chase the overdue invoices.");
      if (role === "toolResult" && text.startsWith("Created")) return answer("Invoices has it.");
      return answer("On it.");
    };
    // The host dies at the commit that hands the new bot its job: the bot exists, and the job has not reached it.
    const crash = crashable(new MemoryStorage(), [
      (writes) =>
        writes.some(
          (write) =>
            write.type === "submission" &&
            write.value.conversationId !== 1 &&
            write.value.requestId?.startsWith("handoff:") === true,
        ),
    ]);
    const first = await openWorkspace(route, crash.storage, false);
    void first.root.submit({ type: "input", content: "Make a bot for invoices." }, context);
    await crash.died();
    await first.harness.close(context).catch(() => undefined);

    crash.revive();
    const again = await openWorkspace(route, crash.storage, false);
    await drain(again.harness);
    const bots = await botsNamed(again.harness, "Invoices");
    expect(bots).toHaveLength(1);
    made = bots[0]!.id;
    const jobs = await inputs(again.harness, (await again.harness.conversation(made, context))!);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toContain("Chase the overdue invoices.");
    await again.harness.close(context);
  });

  it(`refuses to make a bot for a request that has passed through ${MAX_HOPS} bots`, async () => {
    let chatId = 0;
    const refusals: string[] = [];
    const world = await openWorkspace(({ role, text }) => {
      if (role === "user" && text.includes("Start")) return send(chatId, "Ping.");
      // At the third hop the request asks for a new bot instead of being handed back.
      if (role === "user" && text.startsWith(`${HANDOFF_PREFIX} Main`))
        return text.includes("hop 3]") ? create("Loop", "Keep going.") : send(1, "Pong.");
      if (role === "user" && text.startsWith(`${HANDOFF_PREFIX} Research`))
        return send(chatId, "Ping.");
      if (role === "toolResult" && text.startsWith("Not created")) refusals.push(text);
      return answer("Done.");
    });
    chatId = world.chat!.id;
    await say(world.root, "Start.");
    await drain(world.harness);
    expect(await botsNamed(world.harness, "Loop")).toEqual([]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain(`already passed through ${MAX_HOPS} bots`);
    await world.harness.close(context);
  });
});
