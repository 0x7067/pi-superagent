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
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { conversationSnapshot } from "../src/client/session-state.ts";
import { EMPTY_ANSWER_NUDGE } from "../src/empty-answer.ts";
import { botPost } from "../src/protocol.ts";
import { MAX_REPLIES_PER_RUN } from "../src/reply.ts";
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
