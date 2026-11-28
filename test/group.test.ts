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
  type Conversation,
  type ConversationId,
  ConversationTranscript,
  type ConversationView,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { botPost, GROUP_PREFIX, MAX_GROUP_HOPS, readGroup, sayInGroup } from "../src/group.ts";
import { listContactableBots } from "../src/person-chat.ts";
import { createChat } from "../src/person-chat.ts";
import { conversationSnapshot } from "../src/client/session-state.ts";
import { personInput } from "../src/protocol.ts";
import { lastSaidBack } from "../src/said.ts";
import { drain } from "./drain.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** Who is asked, and what they last read: the bot's own conversation id, the role and the words. */
type Route = (asked: {
  readonly bot: number;
  readonly role: string;
  readonly text: string;
}) => ReturnType<typeof fauxAssistantMessage>;

/**
 * A workspace of three bots — Main, Research and Writer — and a group of the last two plus Main, whose model answers
 * by `route`. The faux provider does not say which conversation asks, so each bot's system prompt does: its identity
 * names it.
 */
async function openWorkspace(route: Route) {
  const faux = fauxProvider();
  const ids = new Map<string, number>();
  const step: FauxResponseStep = (request) => {
    // Every system message of the conversation's context: the identity section names the bot in the first of them.
    const system = request.messages
      .filter((message) => (message.role as string) === "system")
      .map((message) => {
        const prompt = message as unknown as {
          content?: unknown;
          sections?: Record<string, unknown>;
        };
        return [
          String(prompt.content ?? ""),
          ...Object.values(prompt.sections ?? {}).map(String),
        ].join("\n");
      })
      .join("\n");
    const bot = [...ids].find(([name]) => system.includes(`You are ${name},`))?.[1] ?? 1;
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    return route({ bot, role: last.role, text: textOf(last) });
  };
  faux.setResponses(Array.from({ length: 80 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const agent = createAgent({ mainModel: model, workerModel: model, harness: () => harness });
  harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  await harness.root(context);
  const made = await harness.commit(async (tx) => {
    const research = await createChat(tx, { name: "Research", picture: "🔭" });
    const writer = await createChat(tx, { name: "Writer", picture: "📚" });
    const group = await createChat(tx, {
      name: "Launch",
      members: [1 as ConversationId, research.id, writer.id],
    });
    return { research: research.id, writer: writer.id, group: group.id };
  }, context);
  ids.set("Main", 1);
  ids.set("Research", made.research);
  ids.set("Writer", made.writer);
  const group = (await readGroup(harness, made.group, context))!;
  return { harness, ...made, groupRecord: group };
}

/** Every message a conversation's model saw from a person, a bot or a group, oldest first. */
async function inputs(harness: Harness, conversation: number): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: conversation as ConversationId }, 200),
    context,
  );
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
}

/** The group's transcript as a person reads it: who said what, in order. */
async function transcript(harness: Harness, group: number): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: group as ConversationId }, 200),
    context,
  );
  return page.items.toReversed().flatMap((entry) => {
    const person = personInput(entry);
    if (person !== undefined) return [`${person.author}: ${person.text}`];
    const post = botPost(entry);
    return post === undefined ? [] : [`${post.picture} ${post.name}: ${post.text}`];
  });
}

/** A conversation as the person reads it in the app: each entry's role, speaker and words. */
async function personView(harness: Harness, conversation: number): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: conversation as ConversationId }, 200),
    context,
  );
  const view = new ConversationTranscript(async () => ({ items: [] })).merge({
    conversation: { id: conversation as ConversationId },
    entries: page.items.toReversed(),
    docs: {},
  } as unknown as ConversationView);
  return conversationSnapshot(conversation, view).entries.flatMap((entry) =>
    entry.role === "user" || entry.role === "assistant"
      ? [
          `${entry.role}${entry.speaker === undefined ? "" : ` ${entry.speaker.picture} ${entry.speaker.name}`}: ${entry.text}`,
        ]
      : [],
  );
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

/**
 * The line a conversation's row shows: the last thing its bot said there, read from the newest entry back as the Worker
 * reads it, one entry a page, so every turn's opener lies past a page's edge.
 */
async function rowLine(harness: Harness, conversation: number): Promise<string> {
  return harness.commit(async (tx) => {
    let cursor: Parameters<typeof tx.scanEntries>[2];
    let done = false;
    return lastSaidBack(async () => {
      if (done) return undefined;
      const page = await tx.scanEntries(
        { conversationId: conversation as ConversationId, order: "descending" },
        1,
        cursor,
      );
      cursor = page.next;
      done = cursor === undefined;
      return page.items[0];
    });
  }, context);
}

const post = (group: number, message: string) =>
  fauxAssistantMessage([fauxToolCall("post_to_group", { group, message })], {
    stopReason: "toolUse",
  });
const answer = (words: string) => fauxAssistantMessage([fauxText(words)]);

describe("a group chat of bots", () => {
  it("hands the person's message to every bot, shows each answer in its own name, and lets the others read it", async () => {
    let group = 0;
    let research = 0;
    const world = await openWorkspace(({ bot, role, text }) => {
      if (role === "toolResult") return answer("Done.");
      // Research answers the person; Writer builds on what Research said; Main has nothing to add.
      if (bot === research && text.includes("Alice:")) return post(group, "Three sources found.");
      if (bot !== research && bot !== 1 && text.includes("Research:"))
        return post(group, "I will draft from those.");
      return answer("Nothing to add.");
    });
    group = world.group;
    research = world.research;
    await sayInGroup(
      world.harness,
      world.groupRecord,
      { author: "Alice", text: "Plan the launch post.", requestId: "launch-1" },
      context,
    );
    await drain(world.harness);

    expect(await transcript(world.harness, group)).toEqual([
      "Alice: Plan the launch post.",
      "🔭 Research: Three sources found.",
      "📚 Writer: I will draft from those.",
    ]);
    // Each bot read the person's message; the others read Research's answer, and nobody is woken by Writer's,
    // which answered a bot.
    const hop1 = `${GROUP_PREFIX} Launch · id ${group} · hop 1] Alice:\nPlan the launch post.`;
    const hop2 = `${GROUP_PREFIX} Launch · id ${group} · hop 2] Research:\nThree sources found.`;
    expect(await inputs(world.harness, 1)).toEqual([hop1, hop2]);
    expect(await inputs(world.harness, world.writer)).toEqual([hop1, hop2]);
    expect(await inputs(world.harness, world.research)).toEqual([hop1]);
    await world.harness.close(context);
  });

  // https://docs.x.ai/grok-bot/chat-and-collaboration#keep-replies-in-the-group: "When you write in a group chat, the
  // Bots answer there", and a bot's own chat holds what it says to the person there. A bot reads the group in its own
  // conversation, with its memory and its private chat, but the person reads that chat without the group's talk.
  it("keeps the group's talk out of each bot's own chat as the person reads it, and shows the group each bot's name and picture", async () => {
    let group = 0;
    let research = 0;
    const world = await openWorkspace(({ bot, role, text }) => {
      if (text.includes("Morning")) return answer("Morning, Alice.");
      if (text.includes("What did you do")) return answer("Read the launch plan in the group.");
      if (role === "toolResult") return answer("Posted my sources in the group.");
      if (bot === research && text.includes("Alice:")) return post(group, "Three sources found.");
      return answer("Nothing to add there.");
    });
    group = world.group;
    research = world.research;
    const main = (await world.harness.conversation(1 as ConversationId, context))!;
    await say(main, "[Alice]\nMorning.");
    await sayInGroup(
      world.harness,
      world.groupRecord,
      { author: "Alice", text: "Plan the launch post.", requestId: "launch-2" },
      context,
    );
    await drain(world.harness);
    await say(main, "[Alice]\nWhat did you do?");

    // Main read the group and its own chat alike, but its chat shows the person only what was said to them.
    expect(await inputs(world.harness, 1)).toContain(
      `${GROUP_PREFIX} Launch · id ${group} · hop 1] Alice:\nPlan the launch post.`,
    );
    expect(await personView(world.harness, 1)).toEqual([
      "user: [Alice]\nMorning.",
      "assistant: Morning, Alice.",
      "user: [Alice]\nWhat did you do?",
      "assistant: Read the launch plan in the group.",
    ]);
    // Research said nothing to the person in its own chat: the group's message and its turn there are the group's.
    expect(await personView(world.harness, research)).toEqual([]);
    expect(await rowLine(world.harness, research)).toBe("");
    expect(await rowLine(world.harness, 1)).toBe("Read the launch plan in the group.");
    // In the group, each answer wears the name and picture of the bot that gave it.
    expect(await personView(world.harness, group)).toEqual([
      "user: [Alice]\nPlan the launch post.",
      "assistant 🔭 Research: Three sources found.",
    ]);
    await world.harness.close(context);
  });

  it(`stops bots that answer every message after ${MAX_GROUP_HOPS} hops`, async () => {
    let group = 0;
    const world = await openWorkspace(({ role, text }) => {
      if (role === "toolResult") return answer("Done.");
      // Every bot answers every group message it reads: only the bound ends it.
      if (text.startsWith(GROUP_PREFIX)) return post(group, "Me too.");
      return answer("Hm.");
    });
    group = world.group;
    await sayInGroup(
      world.harness,
      world.groupRecord,
      { author: "Alice", text: "Go.", requestId: "go" },
      context,
    );
    await drain(world.harness);

    const seen = [
      ...(await inputs(world.harness, 1)),
      ...(await inputs(world.harness, world.research)),
      ...(await inputs(world.harness, world.writer)),
    ].flatMap((text) => /· hop (\d+)\]/u.exec(text)?.[1] ?? []);
    expect(Math.max(...seen.map(Number))).toBe(MAX_GROUP_HOPS);
    // Three bots: three answers to the person, and each answer reaches the two others, who answer once more.
    const posts = (await transcript(world.harness, group)).filter(
      (line) => !line.startsWith("Alice"),
    );
    expect(posts.length).toBeLessThanOrEqual(3 + 3 * 2);
    expect(posts.length).toBeGreaterThanOrEqual(3);
    await world.harness.close(context);
  });

  it("keeps counting hops when bots carry a message from one group to another", async () => {
    // Research and Writer share a second group, and every bot answers a group message in the other group it shares:
    // were each group to count alone, every crossing would start the count over and nothing would end the chain.
    let launch = 0;
    let echo = 0;
    const world = await openWorkspace(({ bot, role, text }) => {
      if (role === "toolResult" || bot === 1) return answer("Nothing to add.");
      const from = Number(/· id (\d+) ·/u.exec(text)?.[1]);
      if (from === launch) return post(echo, "Carried over.");
      if (from === echo) return post(launch, "Carried back.");
      return answer("Hm.");
    });
    launch = world.group;
    echo = await world.harness.commit(
      async (tx) =>
        (
          await createChat(tx, {
            name: "Echo",
            members: [world.research as ConversationId, world.writer as ConversationId],
          })
        ).id,
      context,
    );
    await sayInGroup(
      world.harness,
      world.groupRecord,
      { author: "Alice", text: "Go.", requestId: "go" },
      context,
    );
    await drain(world.harness);

    // Alice reaches the three bots (hop 1); Research and Writer each carry it to Echo, which reaches the other (hop
    // 2); each carries that back to Launch, which reaches nobody: the chain has come as far as a group lets it.
    const relayed = [
      ...(await inputs(world.harness, 1)),
      ...(await inputs(world.harness, world.research)),
      ...(await inputs(world.harness, world.writer)),
    ].filter((text) => text.startsWith(GROUP_PREFIX));
    expect(relayed).toHaveLength(5);
    expect(await transcript(world.harness, echo)).toHaveLength(2);
    expect(await transcript(world.harness, launch)).toHaveLength(3);
    await world.harness.close(context);
  });

  it("records the same request once, and refuses a post from a bot that is not a member", async () => {
    const results: string[] = [];
    let group = 0;
    const world = await openWorkspace(({ role, text }) => {
      if (role === "toolResult") {
        results.push(text);
        return answer("Done.");
      }
      if (text.includes("Post in the group")) return post(group, "Hello, group.");
      return answer("Nothing to add.");
    });
    group = world.group;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await sayInGroup(
        world.harness,
        world.groupRecord,
        { author: "Alice", text: "Hello.", requestId: "hello" },
        context,
      );
    }
    await drain(world.harness);
    expect(await transcript(world.harness, group)).toEqual(["Alice: Hello."]);
    expect(await inputs(world.harness, world.research)).toHaveLength(1);

    // A bot outside the group cannot speak in it.
    const outsider: Conversation = (await world.harness.conversation(
      await world.harness.commit(
        async (tx) => (await createChat(tx, { name: "Outsider" })).id,
        context,
      ),
      context,
    ))!;
    await (
      await outsider.submit({ type: "input", content: "Post in the group." }, context)
    ).wait(context);
    await drain(world.harness);
    expect(results.at(-1)).toBe("Not posted: you are not a member of Launch.");
    expect(await transcript(world.harness, group)).toEqual(["Alice: Hello."]);
    // A group is no bot: handoffs never list it.
    expect(
      (await listContactableBots(world.harness, context)).map(({ name }) => name),
    ).not.toContain("Launch");
    await world.harness.close(context);
  });
});
