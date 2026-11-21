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
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/computer.ts";
import { MAX_SKILLS, SkillLibrary, skillFile } from "../src/skills.ts";
import { crashable } from "./crash.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const computer = computerId("test");
const WEEKLY = "/home/user/skills/weekly-summary/SKILL.md";

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** The prompt a request carries in effect: each section's latest text, as pi-durable sends only what changed. */
const effectivePrompt = (messages: readonly Message[]): string => {
  const sections = new Map<string, string>();
  for (const message of messages) {
    if ((message.role as string) !== "system") continue;
    const system = message as Extract<Message, { role: "system" }>;
    for (const [key, text] of Object.entries(system.sections ?? {})) {
      if (text === null) sections.delete(key);
      else sections.set(key, text);
    }
  }
  return [...sections.values()].join("\n");
};

async function openWorkspace(script: FauxResponseStep[], storage: Storage = new MemoryStorage()) {
  const faux = fauxProvider();
  faux.setResponses(script);
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
  });
  const harness = await Harness.open(storage, { ...agent.options, models }, context);
  const chat = () => harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  return { harness, sandboxes, chat, root: await harness.root(context) };
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

const save = (name: string) =>
  fauxAssistantMessage(
    [
      fauxToolCall("save_skill", {
        name,
        description: "Summarize the week's support email every Friday",
        instructions: "1. Read the week's support email.\n2. Post a summary in #support.",
      }),
    ],
    { stopReason: "toolUse" },
  );

/** What a save of version `v` holds: its own description and instructions, told apart by the version. */
const version = (v: string) => ({
  description: `Version ${v} of the weekly summary`,
  instructions: `Version ${v}: post the week's summary in #support.`,
});

/** A save's answer, and the request of the conversation that asked for it. */
type Answer = { readonly asked: string; readonly text: string };

/**
 * Bots that save what a request names, `save <skill> version <v>`, and end their turn on the save's answer. Several
 * conversations share them, so each answers by what its request carries rather than by its turn.
 */
function savingBots(answers: Answer[], answered: () => void = () => {}): FauxResponseStep[] {
  const bot: FauxResponseStep = (request) => {
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    if (last.role === "toolResult") {
      const asked = textOf(request.messages.find((message) => message.role === "user")!);
      answers.push({ asked, text: textOf(last) });
      answered();
      return fauxAssistantMessage([fauxText("Done.")]);
    }
    const [, name, v] = /save (\S+) version (\S+)/u.exec(textOf(last))!;
    return fauxAssistantMessage([fauxToolCall("save_skill", { name, ...version(v!) })], {
      stopReason: "toolUse",
    });
  };
  return Array.from({ length: 12 }, () => bot);
}

const weeklyOf = (v: string) =>
  skillFile("weekly-summary", version(v).description, version(v).instructions);

describe("a workspace's skills", () => {
  it("saves a skill as a file on the computer, and every bot's prompt lists it", async () => {
    let otherPrompt = "";
    const world = await openWorkspace([
      save("weekly-support-summary"),
      fauxAssistantMessage([fauxText("Saved.")]),
      (request) => {
        otherPrompt = effectivePrompt(request.messages);
        return fauxAssistantMessage([fauxText("I can run weekly-support-summary.")]);
      },
    ]);
    await say(world.root, "Save how you did that as a skill.");
    const other = await world.chat();
    await say(other, "What can you do?");

    const file = world.sandboxes.files
      .get(computerId("test"))
      ?.get("/home/user/skills/weekly-support-summary/SKILL.md");
    expect(new TextDecoder().decode(file)).toBe(
      '---\nname: weekly-support-summary\ndescription: "Summarize the week\'s support email every Friday"\n---\n\n' +
        "1. Read the week's support email.\n2. Post a summary in #support.\n",
    );
    expect(otherPrompt).toContain(
      "- weekly-support-summary (skills/weekly-support-summary/SKILL.md): Summarize the week's support email every Friday",
    );
    await world.harness.close(context);
  });

  it("refuses a name that is not a path segment, and saves nothing", async () => {
    const results: string[] = [];
    const world = await openWorkspace([
      save("../../etc/passwd"),
      (request) => {
        results.push(
          textOf(request.messages.findLast((message) => message.role === "toolResult")!),
        );
        return fauxAssistantMessage([fauxText("Could not save it.")]);
      },
    ]);
    await say(world.root, "Save it as a skill.");
    expect(results[0]).toMatch(/^Not saved: a skill's name is lowercase letters/u);
    expect((await world.harness.snapshot(SkillLibrary, context))?.skills ?? []).toEqual([]);
    expect(world.sandboxes.files.get(computer)?.size ?? 0).toBe(0);
    await world.harness.close(context);
  });

  it("removes a skill from the library and leaves its file", async () => {
    const world = await openWorkspace([
      save("weekly-support-summary"),
      fauxAssistantMessage([fauxText("Saved.")]),
      fauxAssistantMessage([fauxToolCall("remove_skill", { name: "weekly-support-summary" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Removed.")]),
    ]);
    await say(world.root, "Save it as a skill.");
    await say(world.root, "Drop that skill.");
    expect((await world.harness.snapshot(SkillLibrary, context))?.skills).toEqual([]);
    expect(
      world.sandboxes.files.get(computer)?.has("/home/user/skills/weekly-support-summary/SKILL.md"),
    ).toBe(true);
    await world.harness.close(context);
  });

  it("gives the last free place to one of two bots saving a new skill at once, and refuses the other", async () => {
    // Every write of a skill is held until both saves have written or been answered: neither save finishes before
    // the other has gone as far as it can.
    const answers: Answer[] = [];
    const held: (() => void)[] = [];
    const releaseWhenBothArrived = () => {
      if (held.length + answers.length < 2) return;
      for (const resume of held.splice(0)) resume();
    };
    const world = await openWorkspace(savingBots(answers, releaseWhenBothArrived));
    world.sandboxes.onWrite = (_id, path) => {
      if (!path.includes("/skills/")) return;
      return new Promise<void>((resume) => {
        held.push(resume);
        releaseWhenBothArrived();
      });
    };
    await world.harness.commit(async (tx) => {
      const library = await tx.doc(SkillLibrary);
      for (let index = 0; index < MAX_SKILLS - 1; index++)
        library.skills.push({ name: `skill-${index}`, description: "A saved task", at: 0 });
    }, context);

    const other = await world.chat();
    await Promise.all([
      say(world.root, "save weekly-summary version A"),
      say(other, "save monthly-summary version B"),
    ]);

    const library = (await world.harness.snapshot(SkillLibrary, context))!;
    expect(library.skills).toHaveLength(MAX_SKILLS);
    const saved = answers.filter(({ text }) => text.startsWith("Saved the skill "));
    const refused = answers.filter(({ text }) => text.startsWith("Not saved: the library holds"));
    expect([saved.length, refused.length]).toEqual([1, 1]);
    // The refused save wrote no file; the saved one did, and is the library's newest entry.
    const name = library.skills.at(-1)!.name;
    expect(saved[0]!.text).toContain(name);
    expect(
      [...world.sandboxes.files.get(computer)!.keys()].filter((path) => path.includes("/skills/")),
    ).toEqual([`/home/user/skills/${name}/SKILL.md`]);
    await world.harness.close(context);
  });

  it("leaves the file and the library on the same save when two bots save one name at once", async () => {
    // Bot A's write lands, and A is held there until bot B has saved: B's write lands after A's, and A's call goes
    // on only after B's has finished.
    const answers: Answer[] = [];
    const world = await openWorkspace(savingBots(answers));
    const aWrote = Promise.withResolvers<void>();
    const bSaved = Promise.withResolvers<void>();
    world.sandboxes.onWrite = (_id, _path, content) => {
      if (!content.includes("Version A:")) return;
      aWrote.resolve();
      return bSaved.promise;
    };
    const other = await world.chat();

    const a = say(world.root, "save weekly-summary version A");
    await aWrote.promise;
    await say(other, "save weekly-summary version B");
    bSaved.resolve();
    await a;

    expect(answers.map(({ text }) => text)).toEqual([
      "Saved the skill weekly-summary at skills/weekly-summary/SKILL.md.",
      "Saved the skill weekly-summary at skills/weekly-summary/SKILL.md.",
    ]);
    // B saved last, and the description every bot's prompt lists is the one of the file it reads.
    expect(
      (await world.harness.snapshot(SkillLibrary, context))!.skills.map(
        ({ description }) => description,
      ),
    ).toEqual([version("B").description]);
    expect(world.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("B"));
    await world.harness.close(context);
  });

  it("does not put a save an eviction cut off back over a newer save another bot made since", async () => {
    // The first host dies at the commit that would answer bot A's save: A's save and its file are durable, and its
    // call is unfinished, so the next host runs the call again.
    const crash = crashable(new MemoryStorage(), [
      (writes) =>
        writes.some(
          (write) =>
            write.type === "entry" &&
            write.value.kind === "pi.tool-result" &&
            write.value.conversationId === ROOT_CONVERSATION_ID,
        ),
    ]);
    const host = await openWorkspace(savingBots([]), crash.storage);
    const otherId = (await host.chat()).id;
    await host.root.submit({ type: "input", content: "save weekly-summary version A" }, context);
    await crash.died();
    await host.harness.closed;
    expect(host.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("A"));

    crash.revive();
    const answers: Answer[] = [];
    const next = await openWorkspace(savingBots(answers), crash.storage);
    // The computer outlives the host, as the workspace's sandbox does.
    next.sandboxes.files.set(computer, host.sandboxes.files.get(computer)!);
    // Any write of A's version is held until bot B has saved its newer one, so A's rerun finishes after B's save.
    const bSaved = Promise.withResolvers<void>();
    next.sandboxes.onWrite = (_id, _path, content) =>
      content.includes("Version A:") ? bSaved.promise : undefined;
    await say(
      (await next.harness.conversation(otherId, context))!,
      "save weekly-summary version B",
    );
    bSaved.resolve();
    await next.harness.waitForIdle(context);

    // A's call ran again and was answered, and B's save is what the library and the file hold.
    expect(answers.map(({ asked }) => asked).toSorted()).toEqual([
      "save weekly-summary version A",
      "save weekly-summary version B",
    ]);
    expect(
      (await next.harness.snapshot(SkillLibrary, context))!.skills.map(
        ({ description }) => description,
      ),
    ).toEqual([version("B").description]);
    expect(next.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("B"));
    await next.harness.close(context);
  });
});
