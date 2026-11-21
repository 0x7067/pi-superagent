import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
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
  createRegistry,
  Harness,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { crashable } from "./crash.ts";
import {
  addNote,
  BotMemory,
  MAX_NOTE_CHARACTERS,
  type MemoryNote,
  memoryExtension,
  memoryTools,
  SharedMemory,
} from "../src/memory.ts";

const context = BACKGROUND_CONTEXT;

/**
 * The prompt a request carries in effect: its system messages in order, each section's latest text winning and a `null`
 * section removing it, as pi-durable sends only what changed since the last request.
 */
const effectivePrompt = (messages: readonly Message[]): string => {
  const sections = new Map<string, string>();
  const bodies: string[] = [];
  for (const message of messages) {
    if ((message.role as string) !== "system") continue;
    const system = message as Extract<Message, { role: "system" }>;
    if (typeof system.content === "string") bodies.push(system.content);
    for (const [key, text] of Object.entries(system.sections ?? {})) {
      if (text === null) sections.delete(key);
      else sections.set(key, text);
    }
  }
  return [...bodies, ...sections.values()].join("\n");
};
const NOW = Date.parse("2026-11-20T12:00:00.000Z");

/** A workspace whose model's answers the test scripts, recording the system prompt of every request it is sent. */
async function openWorkspace(storage: Storage = new MemoryStorage()) {
  const faux = fauxProvider();
  const prompts: string[] = [];
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(memoryExtension);
  const harness = await Harness.open(storage, { models, registry, now: () => NOW }, context);
  const agent = {
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [memoryExtension],
    tools: memoryTools,
  };
  const bot = async (conversation: Conversation) => {
    await conversation.configure(agent, context);
    return conversation;
  };
  /** Each scripted answer records the prompt the request carried before it answers. */
  const script = (...answers: AssistantMessage[]) =>
    faux.setResponses(
      answers.map((answer): FauxResponseStep => (request) => {
        prompts.push(effectivePrompt(request.messages));
        return answer;
      }),
    );
  const say = async (conversation: Conversation, content: string) => {
    const submission = await conversation.submit({ type: "input", content }, context);
    const settled = await submission.wait(context);
    expect(settled.status).toBe("done");
  };
  const newChat = async () =>
    await bot(await harness.createConversation({ ownership: { kind: "ownerless" } }, context));
  return {
    harness,
    storage,
    prompts,
    script,
    say,
    root: await bot(await harness.root(context)),
    newChat,
  };
}

const remember = (args: { kind: string; text: string; shared?: boolean }) =>
  fauxAssistantMessage([fauxToolCall("remember", args)], { stopReason: "toolUse" });
const answer = (words: string) => fauxAssistantMessage([fauxText(words)]);

/**
 * A scripted model shows what a bot's memory gives the model and what its tools change, not that a model follows it:
 * these tests check the notes the model receives, by their text, and the notes stored. That the real model follows
 * them was checked with it in #197's real-model check: after a Worker restart, chat A still answered in the two
 * sentences its rule asked for, and chat B's memory section held only the shared fact, with no trace of A's rule.
 */
describe("a bot's memory", () => {
  it("keeps a rule it was given and gives it to the model in every later request, after the session reopens too", async () => {
    // A storage that outlives its host, as a Durable Object's SQLite outlives an eviction.
    const world = await openWorkspace(crashable(new MemoryStorage(), []).storage);
    world.script(
      remember({ kind: "rule", text: "Never send an email without the person's approval." }),
      answer("Understood."),
    );
    await world.say(world.root, "From now on, never send an email without my approval.");
    await world.harness.close(context);

    // The same storage opened again, as an evicted Durable Object reopens its SQLite.
    const reopened = await openWorkspace(world.storage);
    reopened.script(answer("I draft it and wait for your yes."));
    await reopened.say(reopened.root, "Email the landlord about the leak.");

    expect((await reopened.harness.snapshot(BotMemory, reopened.root.id, context))!.notes).toEqual([
      expect.objectContaining({
        kind: "rule",
        text: "Never send an email without the person's approval.",
      }),
    ]);
    expect(reopened.prompts[0]).toContain("Never send an email without the person's approval.");
    await reopened.harness.close(context);
  });

  it("keeps a bot's own notes to itself and shares only what it marks shared", async () => {
    const world = await openWorkspace();
    world.script(
      remember({ kind: "preference", text: "Prefers replies under three sentences." }),
      remember({
        kind: "fact",
        text: "The person's name is Pedro; time zone America/Sao_Paulo.",
        shared: true,
      }),
      answer("Noted."),
    );
    await world.say(world.root, "I'm Pedro, in São Paulo. Keep replies short.");

    const other = await world.newChat();
    world.script(answer("Hello, Pedro."));
    await world.say(other, "Hi.");

    expect(
      (await world.harness.snapshot(SharedMemory, context))!.notes.map(({ text }) => text),
    ).toEqual(["The person's name is Pedro; time zone America/Sao_Paulo."]);
    expect(
      (await world.harness.snapshot(BotMemory, world.root.id, context))!.notes.map(
        ({ text }) => text,
      ),
    ).toEqual(["Prefers replies under three sentences."]);
    const otherPrompt = world.prompts.at(-1)!;
    expect(otherPrompt).toContain("The person's name is Pedro; time zone America/Sao_Paulo.");
    expect(otherPrompt).not.toContain("Prefers replies under three sentences.");
    await world.harness.close(context);
  });

  it("forgets a note it is asked to forget, and the prompt no longer carries it", async () => {
    const world = await openWorkspace();
    world.script(remember({ kind: "fact", text: "Works at Acme." }), answer("Noted."));
    await world.say(world.root, "I work at Acme.");
    const [note] = (await world.harness.snapshot(BotMemory, world.root.id, context))!.notes;

    world.script(
      fauxAssistantMessage([fauxToolCall("forget", { id: note!.id })], { stopReason: "toolUse" }),
      answer("Forgotten."),
      answer("You haven't told me where you work."),
    );
    await world.say(world.root, "Forget where I work.");
    await world.say(world.root, "Where do I work?");

    expect((await world.harness.snapshot(BotMemory, world.root.id, context))!.notes).toEqual([]);
    expect(world.prompts.at(-1)).not.toContain("Works at Acme.");
    await world.harness.close(context);
  });

  it("refuses a note longer than a note, and saves nothing", async () => {
    const world = await openWorkspace();
    world.script(
      remember({ kind: "fact", text: "x".repeat(MAX_NOTE_CHARACTERS + 1) }),
      answer("Too long to keep."),
    );
    await world.say(world.root, "Remember this whole document.");
    expect((await world.harness.snapshot(BotMemory, world.root.id, context))?.notes ?? []).toEqual(
      [],
    );
    expect((await world.harness.snapshot(SharedMemory, context))?.notes ?? []).toEqual([]);
    await world.harness.close(context);
  });
});

describe("the bound on a memory", () => {
  const note = (id: string, kind: MemoryNote["kind"]): MemoryNote => ({
    id,
    kind,
    text: id,
    at: NOW,
  });

  it("saves a replayed call's note once", () => {
    const memory = { notes: [note("m1", "fact")] };
    expect(addNote(memory, note("m1", "fact"), 10)).toBe("already");
    expect(memory.notes).toHaveLength(1);
  });

  it("makes room by dropping the oldest log note, never a lasting one", () => {
    const memory = { notes: [note("m1", "rule"), note("m2", "log"), note("m3", "log")] };
    expect(addNote(memory, note("m4", "fact"), 3)).toBe("saved");
    expect(memory.notes.map(({ id }) => id)).toEqual(["m1", "m3", "m4"]);
  });

  it("refuses a new note when only lasting notes fill it", () => {
    const memory = { notes: [note("m1", "rule"), note("m2", "fact")] };
    expect(addNote(memory, note("m3", "preference"), 2)).toBe("full");
    expect(memory.notes.map(({ id }) => id)).toEqual(["m1", "m2"]);
  });
});
