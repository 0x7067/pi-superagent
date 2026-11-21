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
import { type Conversation, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { HANDOFF_PREFIX, MAX_HOPS } from "../src/handoff.ts";
import { createChat, PersonChat } from "../src/person-chat.ts";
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
async function openWorkspace(route: Route) {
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
  harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const root = await harness.root(context);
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

describe("a handoff between bots", () => {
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
    chatId = world.chat.id;
    await say(world.root, "Ask Research for papers on durable agents.");
    await drain(world.harness);

    const toChat = await inputs(world.harness, world.chat);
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
    chatId = world.chat.id;
    await say(world.root, "Start.");
    await drain(world.harness);

    const hops = [
      ...(await inputs(world.harness, world.chat)),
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
});
