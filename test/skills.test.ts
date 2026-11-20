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
import { computerId } from "../src/computer.ts";
import { SkillLibrary } from "../src/skills.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;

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

async function openWorkspace(script: FauxResponseStep[]) {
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
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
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
    expect(world.sandboxes.files.get(computerId("test"))?.size ?? 0).toBe(0);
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
      world.sandboxes.files
        .get(computerId("test"))
        ?.has("/home/user/skills/weekly-support-summary/SKILL.md"),
    ).toBe(true);
    await world.harness.close(context);
  });
});
