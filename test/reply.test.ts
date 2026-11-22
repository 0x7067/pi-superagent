import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type ConversationId,
  ConversationTranscript,
  type ConversationView,
  type Cursor,
  type EntryQuery,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { conversationSnapshot } from "../src/client/session-state.ts";
import { EMPTY_ANSWER_NUDGE } from "../src/empty-answer.ts";
import { botPost, GROUP_RELAY_KIND } from "../src/protocol.ts";
import { MAX_REPLIES_PER_RUN, repliesSince } from "../src/reply.ts";
import { searchConversations } from "../src/search.ts";
import { lastSaid, lastSaidBack } from "../src/said.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** A workspace's main bot whose model answers `steps` in order; what each request last carried is recorded. */
async function open(steps: ReturnType<typeof fauxAssistantMessage>[]) {
  const faux = fauxProvider();
  const asked: string[] = [];
  faux.setResponses(
    steps.map((step) => (request: { messages: readonly Message[] }) => {
      const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
      asked.push(textOf(last));
      return step;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const agent = createAgent({ mainModel: model, workerModel: model, harness: () => harness });
  harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const root = await harness.root(context);
  const say = async (content: string) => {
    const settled = await (await root.submit({ type: "input", content }, context)).wait(context);
    expect(settled.status).toBe("done");
  };
  return { harness, root, asked, say };
}

async function entriesOf(harness: Harness) {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: 1 as ConversationId }, 200),
    context,
  );
  return page.items.toReversed();
}

/** The main conversation as the person reads it in the app: each message's role and words. */
async function personView(harness: Harness): Promise<string[]> {
  const view = new ConversationTranscript(async () => ({ items: [] })).merge({
    conversation: { id: 1 as ConversationId },
    entries: await entriesOf(harness),
    docs: {},
  } as unknown as ConversationView);
  // An answer left with neither words nor calls reads as nothing: it stays only for the turn's time and cost.
  return conversationSnapshot(1, view).entries.flatMap((entry) =>
    entry.role === "user" ||
    (entry.role === "assistant" && (entry.text !== "" || entry.toolCalls !== undefined))
      ? [
          `${entry.role}${entry.speaker === undefined ? "" : ` ${entry.speaker.name}`}: ${entry.text}${
            entry.toolCalls === undefined
              ? ""
              : ` [${entry.toolCalls.map((call) => call.name).join(", ")}]`
          }`,
        ]
      : [],
  );
}

/** The line the conversation's row shows, read from the newest entry back as the Worker reads it. */
async function rowLine(harness: Harness): Promise<string> {
  const newestFirst = (await entriesOf(harness)).toReversed();
  return lastSaidBack(async () => newestFirst.shift());
}

const reply = (message: string, notes?: string) =>
  fauxAssistantMessage(
    [...(notes === undefined ? [] : [fauxText(notes)]), fauxToolCall("reply", { message })],
    { stopReason: "toolUse" },
  );

describe("a bot's reply", () => {
  it("is what the person reads: the bot's notes and the reply's own call fold into the turn's work", async () => {
    const world = await open([
      fauxAssistantMessage([fauxText("Let me look."), fauxToolCall("list_schedules", {})], {
        stopReason: "toolUse",
      }),
      reply("Nothing is scheduled.", "No schedules, so I tell them."),
      // An empty answer after a reply is not nudged: the person already has their message.
      fauxAssistantMessage([fauxThinking("Done.")]),
    ]);
    await world.say("What is scheduled?");
    expect(world.asked).not.toContain(EMPTY_ANSWER_NUDGE);
    expect(world.asked).toHaveLength(3);

    const posts = (await entriesOf(world.harness)).flatMap((entry) => {
      const post = botPost(entry);
      return post === undefined ? [] : [post];
    });
    expect(posts).toMatchObject([{ from: 1, text: "Nothing is scheduled." }]);
    // In its own chat the bot speaks as itself, without the name a group shows.
    expect(await personView(world.harness)).toEqual([
      "user: What is scheduled?",
      "assistant:  [list_schedules]",
      "assistant: Nothing is scheduled.",
    ]);
    expect(await rowLine(world.harness)).toBe("Nothing is scheduled.");
    expect(lastSaid(await entriesOf(world.harness))).toBe("Nothing is scheduled.");
    await world.harness.close(context);
  });

  it("leaves a turn that sent none as it always read: its answer is the message", async () => {
    const world = await open([fauxAssistantMessage([fauxText("Hello there.")])]);
    await world.say("Hi");
    expect(await personView(world.harness)).toEqual(["user: Hi", "assistant: Hello there."]);
    expect(await rowLine(world.harness)).toBe("Hello there.");
    await world.harness.close(context);
  });

  it(`sends at most ${MAX_REPLIES_PER_RUN} in one turn`, async () => {
    const calls = Array.from({ length: MAX_REPLIES_PER_RUN + 1 }, (_, index) =>
      fauxToolCall("reply", { message: `Update ${index + 1}.` }),
    );
    const world = await open([
      fauxAssistantMessage(calls, { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxThinking("Done.")]),
    ]);
    await world.say("Keep me posted.");
    const texts = (await entriesOf(world.harness)).flatMap((entry) => {
      const post = botPost(entry);
      return post === undefined ? [] : [post.text];
    });
    expect(texts).toEqual(["Update 1.", "Update 2.", "Update 3."]);
    const refused = (await entriesOf(world.harness)).flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        message.role === "toolResult" && textOf(message).startsWith("Not sent")
          ? [textOf(message)]
          : [],
      ),
    );
    expect(refused).toEqual([`Not sent: one turn sends at most ${MAX_REPLIES_PER_RUN} replies.`]);
    await world.harness.close(context);
  });

  it(`counts ${MAX_REPLIES_PER_RUN} across a turn's tool rounds, and starts over in the next turn`, async () => {
    const world = await open([
      reply("Update 1."),
      reply("Update 2."),
      reply("Update 3."),
      reply("Update 4."),
      fauxAssistantMessage([fauxThinking("Done.")]),
      reply("Next turn."),
      fauxAssistantMessage([fauxThinking("Done.")]),
    ]);
    await world.say("Keep me posted.");
    await world.say("And now?");
    const texts = (await entriesOf(world.harness)).flatMap((entry) => {
      const post = botPost(entry);
      return post === undefined ? [] : [post.text];
    });
    expect(texts).toEqual(["Update 1.", "Update 2.", "Update 3.", "Next turn."]);
    await world.harness.close(context);
  });

  it("reads a turn's replies in the order the bot sent them", async () => {
    const world = await open([
      reply("On it."),
      reply("Done: all green."),
      fauxAssistantMessage([fauxThinking("Done.")]),
    ]);
    await world.say("Check the build.");
    const api = {
      entries: (
        query: Omit<EntryQuery, "conversationId">,
        limit: number,
        cursor: Cursor | undefined,
      ) =>
        world.harness.commit(
          (tx) => tx.scanEntries({ ...query, conversationId: 1 as ConversationId }, limit, cursor),
          context,
        ),
    };
    expect((await repliesSince(api, 1, context)).map((posted) => posted.text)).toEqual([
      "On it.",
      "Done: all green.",
    ]);
    await world.harness.close(context);
  });

  it("is found by search, and the notes of a turn that replied are not", async () => {
    const world = await open([
      reply("Use the blue adapter.", "Weighing the adapters."),
      fauxAssistantMessage([fauxText("Done recording the recommendation.")]),
    ]);
    await world.say("Which adapter?");
    const found = await searchConversations(world.harness, "blue adapter", context);
    expect(found.matches).toMatchObject([{ role: "assistant", snippet: "Use the blue adapter." }]);
    expect((await searchConversations(world.harness, "recording", context)).matches).toEqual([]);
    expect((await searchConversations(world.harness, "weighing", context)).matches).toEqual([]);
    await world.harness.close(context);
  });

  it("is still found after a group's turn that searched history", async () => {
    const world = await open([
      reply("Use the blue adapter."),
      fauxAssistantMessage([fauxThinking("Done.")]),
      fauxAssistantMessage([fauxToolCall("search_history", { question: "Which adapter?" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Nothing found.")]),
      fauxAssistantMessage([fauxText("We picked one earlier.")]),
    ]);
    await world.say("Which adapter?");
    // The group's message opens a turn of its own, which the search leaves out as a lookup.
    const settled = await (
      await world.root.submit(
        {
          type: "input",
          content: "[group Team · id 9 · hop 0] Kim:\nWhat did we pick?",
          entry: {
            kind: GROUP_RELAY_KIND,
            data: { group: 9, hop: 0, from: "Kim", text: "What did we pick?" },
          },
        },
        context,
      )
    ).wait(context);
    expect(settled.status).toBe("done");
    const found = await searchConversations(world.harness, "blue adapter", context);
    expect(found.matches).toMatchObject([{ role: "assistant", snippet: "Use the blue adapter." }]);
    await world.harness.close(context);
  });

  it("streams nothing of the bot's notes once the turn has replied", async () => {
    const world = await open([
      reply("Nothing is scheduled."),
      fauxAssistantMessage([fauxThinking("Done.")]),
    ]);
    await world.say("What is scheduled?");
    const view = new ConversationTranscript(async () => ({ items: [] })).merge({
      conversation: { id: 1 as ConversationId },
      entries: await entriesOf(world.harness),
      docs: {
        "pi.live": {
          run: { taskId: 7, inputs: [] },
          generation: {
            message: { role: "assistant", content: [{ type: "text", text: "Recorded it." }] },
          },
        },
      },
    } as unknown as ConversationView);
    expect(conversationSnapshot(1, view).live?.text).toBe("");
    await world.harness.close(context);
  });

  it("shows the reply as the model writes it, not the notes beside it", () => {
    const view = new ConversationTranscript(async () => ({ items: [] })).merge({
      conversation: { id: 1 as ConversationId },
      entries: [],
      docs: {
        "pi.live": {
          run: { taskId: 7, inputs: [] },
          generation: {
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "Working it out." },
                {
                  type: "toolCall",
                  id: "r1",
                  name: "reply",
                  arguments: { message: "The build is gr" },
                },
              ],
            },
          },
        },
      },
    } as unknown as ConversationView);
    expect(conversationSnapshot(1, view).live?.text).toBe("The build is gr");
  });
});
