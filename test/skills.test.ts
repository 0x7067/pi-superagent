import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseFactory,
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
import { computerId } from "../src/workspaces.ts";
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

const weeklyOf = (v: string) =>
  skillFile("weekly-summary", version(v).description, version(v).instructions);

/** A tool call's answer, and the first request of the conversation that made the call. */
type Answer = { readonly asked: string; readonly text: string; readonly refused: boolean };

/**
 * Bots that do what a request names, `save <skill> version <v>` or `remove <skill>`, and end their turn on the tool's
 * answer. Several conversations share them, so each answers by what its request carries rather than by its turn.
 */
function scriptedBots(answers: Answer[], answered: () => void = () => {}): FauxResponseFactory[] {
  const bot: FauxResponseFactory = (request) => {
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    if (last.role === "toolResult") {
      const asked = textOf(request.messages.find((message) => message.role === "user")!);
      answers.push({ asked, text: textOf(last), refused: last.isError });
      answered();
      return fauxAssistantMessage([fauxText("Done.")]);
    }
    const removal = /^remove (\S+)/u.exec(textOf(last));
    if (removal !== null) {
      return fauxAssistantMessage([fauxToolCall("remove_skill", { name: removal[1]! })], {
        stopReason: "toolUse",
      });
    }
    const [, name, v] = /save (\S+) version (\S+)/u.exec(textOf(last))!;
    return fauxAssistantMessage([fauxToolCall("save_skill", { name, ...version(v!) })], {
      stopReason: "toolUse",
    });
  };
  return Array.from({ length: 16 }, () => bot);
}

/** The library's skills as name and description, and how many saves it has taken. */
async function library(harness: Harness) {
  const library = await harness.snapshot(SkillLibrary, context);
  return {
    skills: (library?.skills ?? []).map(({ name, description }) => ({ name, description })),
    saves: library?.saves ?? 0,
  };
}

describe("a workspace's skills", () => {
  it("saves a skill as a file on the computer, which another bot finds in its prompt and reads", async () => {
    const path = "skills/weekly-support-summary/SKILL.md";
    let read: string | undefined;
    const world = await openWorkspace([
      save("weekly-support-summary"),
      fauxAssistantMessage([fauxText("Saved.")]),
      // The other bot reads the skill only where its prompt names the skill's file.
      (request) =>
        effectivePrompt(request.messages).includes(path)
          ? fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" })
          : fauxAssistantMessage([fauxText("I know no such skill.")]),
      (request) => {
        read = textOf(request.messages.findLast((message) => message.role === "toolResult")!);
        return fauxAssistantMessage([fauxText("Reading the week's support email.")]);
      },
    ]);
    await say(world.root, "Save how you did that as a skill.");
    const other = await world.chat();
    await say(other, "Do the weekly support summary.");

    expect(world.sandboxes.text(computer, `/home/user/${path}`)).toBe(
      '---\nname: weekly-support-summary\ndescription: "Summarize the week\'s support email every Friday"\n---\n\n' +
        "1. Read the week's support email.\n2. Post a summary in #support.\n",
    );
    // The other bot reached the skill through the computer, and what it read is the saved instructions.
    expect(read).toContain("1. Read the week's support email.\n2. Post a summary in #support.");
    expect((await library(world.harness)).skills).toEqual([
      {
        name: "weekly-support-summary",
        description: "Summarize the week's support email every Friday",
      },
    ]);
    await world.harness.close(context);
  });

  it("refuses a name that is not a path segment, and saves nothing", async () => {
    const answers: string[] = [];
    const world = await openWorkspace([
      save("../../etc/passwd"),
      (request) => {
        answers.push(
          textOf(request.messages.findLast((message) => message.role === "toolResult")!),
        );
        return fauxAssistantMessage([fauxText("Could not save it.")]);
      },
    ]);
    await say(world.root, "Save it as a skill.");
    expect(answers).toHaveLength(1);
    expect(await library(world.harness)).toEqual({ skills: [], saves: 0 });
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
    expect((await library(world.harness)).skills).toEqual([]);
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
    const world = await openWorkspace(scriptedBots(answers, releaseWhenBothArrived));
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
        library.skills.push({
          name: `skill-${index}`,
          description: "A saved task",
          at: 0,
          save: 1,
        });
    }, context);

    const other = await world.chat();
    await Promise.all([
      say(world.root, "save weekly-summary version A"),
      say(other, "save monthly-summary version B"),
    ]);

    expect(answers).toHaveLength(2);
    const { skills, saves } = await library(world.harness);
    expect(skills).toHaveLength(MAX_SKILLS);
    expect(saves).toBe(1);
    // Exactly one of the two new skills took the place, and only its file was written.
    const taken = skills
      .map(({ name }) => name)
      .filter((name) => name === "weekly-summary" || name === "monthly-summary");
    expect(taken).toHaveLength(1);
    expect(
      [...world.sandboxes.files.get(computer)!.keys()].filter((path) => path.includes("/skills/")),
    ).toEqual([`/home/user/skills/${taken[0]}/SKILL.md`]);
    await world.harness.close(context);
  });

  it("ends on the newer of two saves of one name, file and library alike, when the older write lands last", async () => {
    // Bot A's write is held before it lands until bot B has saved: A's older write is the last to land.
    const answers: Answer[] = [];
    const world = await openWorkspace(scriptedBots(answers));
    const aWriting = Promise.withResolvers<void>();
    const bSaved = Promise.withResolvers<void>();
    world.sandboxes.onWrite = (_id, _path, content) => {
      if (!content.includes("Version A:")) return;
      aWriting.resolve();
      return bSaved.promise;
    };
    const other = await world.chat();

    const a = say(world.root, "save weekly-summary version A");
    await aWriting.promise;
    await say(other, "save weekly-summary version B");
    bSaved.resolve();
    await a;

    expect(answers).toHaveLength(2);
    // B saved last, and the description every bot's prompt lists is the one of the file it reads.
    expect(await library(world.harness)).toEqual({
      skills: [{ name: "weekly-summary", description: version("B").description }],
      saves: 2,
    });
    expect(world.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("B"));
    await world.harness.close(context);
  });

  it("leaves a removed skill's file on its newest save, though an older write lands after the removal", async () => {
    const answers: Answer[] = [];
    const world = await openWorkspace(scriptedBots(answers));
    const aWriting = Promise.withResolvers<void>();
    const bDone = Promise.withResolvers<void>();
    world.sandboxes.onWrite = (_id, _path, content) => {
      if (!content.includes("Version A:")) return;
      aWriting.resolve();
      return bDone.promise;
    };
    const other = await world.chat();

    const a = say(world.root, "save weekly-summary version A");
    await aWriting.promise;
    await say(other, "save weekly-summary version B");
    await say(other, "remove weekly-summary");
    bDone.resolve();
    await a;

    expect(answers).toHaveLength(3);
    expect((await library(world.harness)).skills).toEqual([]);
    expect(world.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("B"));
    await world.harness.close(context);
  });

  it("keeps describing what a file holds when the computer cannot write a save, and refuses the save", async () => {
    const answers: Answer[] = [];
    let prompt = "";
    const world = await openWorkspace([
      ...scriptedBots(answers).slice(0, 6),
      (request) => {
        prompt = effectivePrompt(request.messages);
        return fauxAssistantMessage([fauxText("Here is what I can do.")]);
      },
    ]);
    await say(world.root, "save weekly-summary version A");
    // Every later write of a skill fails and leaves the computer as it was.
    world.sandboxes.onWrite = (_id, path) =>
      path.includes("/skills/") ? Promise.reject(new Error("the computer is away")) : undefined;
    await say(world.root, "save weekly-summary version B");
    await say(world.root, "save monthly-summary version C");
    await say(await world.chat(), "What can you do?");

    expect(answers.map(({ refused }) => refused)).toEqual([false, true, true]);
    // The weekly entry still describes the file it lists; the new skill is listed, so a bot can see it holds a place
    // and remove it, and its file does not exist yet.
    expect((await library(world.harness)).skills).toEqual([
      { name: "weekly-summary", description: version("A").description },
      { name: "monthly-summary", description: version("C").description },
    ]);
    expect(world.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("A"));
    expect(world.sandboxes.text(computer, "/home/user/skills/monthly-summary/SKILL.md")).toBe(
      undefined,
    );
    expect(prompt).toContain(version("A").description);
    expect(prompt).not.toContain(version("B").description);
    expect(prompt).toContain("skills/monthly-summary/SKILL.md");
    await world.harness.close(context);
  });

  it("lists a new skill's written save when a newer save of it cannot be written", async () => {
    // Bot A's first write of a new skill is held before it lands; meanwhile bot B saves the same name and its write
    // fails, and so does A's write of B's save once A's own has landed.
    const answers: Answer[] = [];
    const world = await openWorkspace(scriptedBots(answers));
    const aWriting = Promise.withResolvers<void>();
    const bRefused = Promise.withResolvers<void>();
    world.sandboxes.onWrite = (_id, _path, content) => {
      if (content.includes("Version B:")) return Promise.reject(new Error("the computer is away"));
      if (!content.includes("Version A:")) return;
      aWriting.resolve();
      return bRefused.promise;
    };
    const other = await world.chat();

    const a = say(world.root, "save weekly-summary version A");
    await aWriting.promise;
    await say(other, "save weekly-summary version B");
    bRefused.resolve();
    await a;

    expect(
      answers
        .map(({ asked, refused }) => ({ asked, refused }))
        .toSorted((x, y) => x.asked.localeCompare(y.asked)),
    ).toEqual([
      { asked: "save weekly-summary version A", refused: false },
      { asked: "save weekly-summary version B", refused: true },
    ]);
    expect((await library(world.harness)).skills).toEqual([
      { name: "weekly-summary", description: version("A").description },
    ]);
    expect(world.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("A"));
    await world.harness.close(context);
  });

  it("lists and replaces a skill a library saved before its saves were numbered", async () => {
    const answers: Answer[] = [];
    let prompt = "";
    const world = await openWorkspace(
      scriptedBots(answers).map((bot, index): FauxResponseFactory => (request, ...rest) => {
        if (index === 0) prompt = effectivePrompt(request.messages);
        return bot(request, ...rest);
      }),
    );
    // The library and the file as the first version of skills left them: no save numbers, and no saved text.
    await world.harness.commit(async (tx) => {
      const library = await tx.doc(SkillLibrary);
      delete library.saves;
      library.skills.push({
        name: "weekly-summary",
        description: version("A").description,
        at: 0,
      });
    }, context);
    world.sandboxes.files.set(
      computer,
      new Map([[WEEKLY, new TextEncoder().encode(weeklyOf("A"))]]),
    );

    await say(world.root, "save weekly-summary version B");

    expect(prompt).toContain("skills/weekly-summary/SKILL.md");
    expect(answers.map(({ refused }) => refused)).toEqual([false]);
    expect(await library(world.harness)).toEqual({
      skills: [{ name: "weekly-summary", description: version("B").description }],
      saves: 1,
    });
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
    const host = await openWorkspace(scriptedBots([]), crash.storage);
    const otherId = (await host.chat()).id;
    await host.root.submit({ type: "input", content: "save weekly-summary version A" }, context);
    await crash.died();
    await host.harness.closed;
    expect(host.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("A"));

    crash.revive();
    const answers: Answer[] = [];
    const next = await openWorkspace(scriptedBots(answers), crash.storage);
    // The computer outlives the host, as the workspace's sandbox does.
    next.sandboxes.files.set(computer, host.sandboxes.files.get(computer)!);
    // Any write of A's version is held before it lands until bot B has saved, so A's rerun writes last.
    const bSaved = Promise.withResolvers<void>();
    next.sandboxes.onWrite = (_id, _path, content) =>
      content.includes("Version A:") ? bSaved.promise : undefined;
    await say(
      (await next.harness.conversation(otherId, context))!,
      "save weekly-summary version B",
    );
    bSaved.resolve();
    await next.harness.waitForIdle(context);

    // A's call ran again and was answered without saving again: the library took A's save once and B's once, and
    // B's is what the library and the file hold.
    expect(answers.map(({ asked }) => asked).toSorted()).toEqual([
      "save weekly-summary version A",
      "save weekly-summary version B",
    ]);
    expect(await library(next.harness)).toEqual({
      skills: [{ name: "weekly-summary", description: version("B").description }],
      saves: 2,
    });
    expect(next.sandboxes.text(computer, WEEKLY)).toBe(weeklyOf("B"));
    await next.harness.close(context);
  });
});
