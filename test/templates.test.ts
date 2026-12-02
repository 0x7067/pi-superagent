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
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { uniqueName } from "./names.ts";
import { createAgent } from "../src/chat.ts";
import { BotExtensions, readBotExtensions } from "../src/extensions.ts";
import { computerId } from "../src/workspaces.ts";
import { HANDOFF_PREFIX, MAX_HOPS, MAX_MESSAGES_PER_RUN } from "../src/handoff.ts";
import { BotMemory } from "../src/memory.ts";
import {
  createChat,
  listContactableBots,
  MAX_AGENT_INSTRUCTIONS,
  PersonChat,
} from "../src/person-chat.ts";
import { DeliverScheduledInstruction, liveDeliveries } from "../src/schedule.ts";
import { SkillLibrary } from "../src/skills.ts";
import {
  type BotTemplate,
  newTemplateCode,
  parseTemplate,
  TEMPLATE_CODE,
  type TemplateStore,
} from "../src/templates.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { env } from "./worker-bindings.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** The deployment's store, in memory: what every workspace of the test reads and writes, as JSON as it is kept. */
class MemoryTemplates implements TemplateStore {
  readonly bodies = new Map<string, string>();
  async put(template: BotTemplate, code?: string): Promise<string> {
    const kept = code ?? newTemplateCode();
    this.bodies.set(kept, JSON.stringify(template));
    return kept;
  }
  async get(code: string): Promise<BotTemplate | undefined> {
    const body = this.bodies.get(code);
    return body === undefined ? undefined : parseTemplate(JSON.parse(body));
  }
  async delete(code: string): Promise<void> {
    this.bodies.delete(code);
  }
}

/** One workspace: its own storage and computer, the deployment's templates, and a model answering by `route`. */
async function openWorkspace(
  templates: TemplateStore,
  route: (last: {
    readonly role: string;
    readonly text: string;
  }) => ReturnType<typeof fauxAssistantMessage>,
) {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  // Every request's model and system prompt, sections included, in the order the model got them.
  const requests: { readonly model: string; readonly system: string }[] = [];
  const step: FauxResponseStep = (request, _options, _state, chosen) => {
    requests.push({
      model: chosen.id,
      system: request.messages
        .filter((message) => (message.role as string) === "system")
        .flatMap((message) => [
          textOf(message),
          ...Object.values(
            (message as { sections?: Record<string, string | null> }).sections ?? {},
          ),
        ])
        .join("\n"),
    });
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    return route({ role: last.role, text: textOf(last) });
  };
  faux.setResponses(Array.from({ length: 30 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  let harness: Harness | undefined;
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
    templates,
    models,
    harness: () => harness,
  });
  harness = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: () => NOW },
    context,
  );
  return { harness, sandboxes, requests, root: await harness.root(context) };
}

/** What a conversation was given to answer, oldest first. */
async function inputs(harness: Harness, conversationId: ConversationId): Promise<string[]> {
  const page = await harness.commit((tx) => tx.scanEntries({ conversationId }, 100), context);
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const answer = (words: string) => fauxAssistantMessage([fauxText(words)]);

const SKILL =
  "1. List the invoices more than 30 days overdue.\n2. Draft one reminder per customer for approval.";

/** A bot with a job, rules of two kinds, facts about the person, a skill, a routine and a transcript. */
async function seedInvoicesBot(world: Awaited<ReturnType<typeof openWorkspace>>) {
  const id = await world.harness.commit(async (tx) => {
    const record = await createChat(tx, { name: "Invoices", picture: "📈" });
    (await tx.doc(BotMemory, record.id)).notes.push(
      {
        id: "m1",
        kind: "rule",
        text: "Never send a reminder without approval.",
        at: NOW,
        shareable: true,
      },
      { id: "m2", kind: "rule", text: "Pedro's bank is Banco Lisboa.", at: NOW },
      { id: "m3", kind: "fact", text: "Pedro lives in Lisbon.", at: NOW },
      { id: "m4", kind: "log", text: "Chased Acme on Monday.", at: NOW },
    );
    await tx.createTask(
      DeliverScheduledInstruction,
      {
        id: "schedule:monday",
        conversationId: record.id,
        instruction: "Chase the overdue invoices.",
        runAt: Date.parse("2026-11-23T09:00:00.000Z"),
        recurrence: { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Madrid" },
      },
      { ownership: { kind: "conversation" }, conversationId: record.id, background: true },
    );
    // A one-off reminder is no routine: a template carries only what recurs.
    await tx.createTask(
      DeliverScheduledInstruction,
      {
        id: "schedule:once",
        conversationId: record.id,
        instruction: "Call Acme back.",
        runAt: Date.parse("2026-11-21T09:00:00.000Z"),
      },
      { ownership: { kind: "conversation" }, conversationId: record.id, background: true },
    );
    return record.id;
  }, context);
  return (await world.harness.conversation(id, context))!;
}

describe("a bot shared as a template", () => {
  it("carries its identity, shareable rules, skills and routines to another workspace, and nothing else", async () => {
    const templates = new MemoryTemplates();
    let shared = "";
    const a = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Save the chase")) {
        return call("save_skill", {
          name: "chase-invoices",
          description: "Chase overdue invoices",
          instructions: SKILL,
        });
      }
      if (role === "user" && text.includes("Share yourself"))
        return call("share_bot", { skills: ["chase-invoices"] });
      if (role === "toolResult" && text.startsWith("Shared as template")) {
        shared = /t_[a-z0-9]{10}/u.exec(text)![0];
        return answer(`Shared: ${shared}`);
      }
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(a);
    await say(bot, "Save the chase as a skill.");
    await say(bot, "Share yourself as a template.");

    expect(shared).toMatch(TEMPLATE_CODE);
    const template = await templates.get(shared);
    expect(template).toEqual({
      version: 1,
      name: "Invoices",
      picture: "📈",
      instructions: ["Never send a reminder without approval."],
      skills: [
        {
          name: "chase-invoices",
          description: "Chase overdue invoices",
          instructions: SKILL,
        },
      ],
      routines: [
        {
          instruction: "Chase the overdue invoices.",
          recurrence: { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Madrid" },
          anchor: Date.parse("2026-11-23T09:00:00.000Z"),
        },
      ],
    });
    // Never the person, the bot's other memory, its history or a one-off reminder.
    const stored = templates.bodies.get(shared)!;
    for (const kept of ["Lisbon", "Banco", "Acme", "Save the chase", "Call Acme back"])
      expect(stored).not.toContain(kept);
    expect((await a.harness.snapshot(PersonChat, bot.id, context))?.shared).toBe(shared);

    // Another workspace imports it by the link that carries the code.
    let imported = 0;
    const b = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Import"))
        return call("import_bot", { code: `https://example.test/api/templates/${shared}` });
      if (role === "toolResult" && text.startsWith("Imported")) {
        imported = Number(/\(id (\d+)\)/u.exec(text)![1]);
        return answer("Imported.");
      }
      return answer("Done.");
    });
    await say(b.root, "Import this bot.");
    expect(imported).toBeGreaterThan(1);
    const copy = imported as ConversationId;
    expect(
      (await listContactableBots(b.harness, context)).find(({ id }) => id === copy),
    ).toMatchObject({
      name: "Invoices",
      picture: "📈",
    });
    expect(await b.harness.snapshot(PersonChat, copy, context)).toMatchObject({
      chat: true,
      template: shared,
    });
    expect((await b.harness.snapshot(BotMemory, copy, context))?.notes).toEqual([
      expect.objectContaining({
        kind: "rule",
        text: "Never send a reminder without approval.",
        shareable: true,
      }),
    ]);
    expect(
      (await b.harness.snapshot(SkillLibrary, context))?.skills.map(({ name }) => name),
    ).toEqual(["chase-invoices"]);
    const file = b.sandboxes.files
      .get(computerId("test"))
      ?.get("/home/user/skills/chase-invoices/SKILL.md");
    expect(new TextDecoder().decode(file)).toContain(SKILL);
    // The routine runs on the copy, at its next Monday after the import.
    const routines = await b.harness.commit((tx) => liveDeliveries(tx, copy), context);
    expect(routines.map(({ instruction }) => instruction.instruction)).toEqual([
      "Chase the overdue invoices.",
    ]);
    expect(routines[0]!.instruction.runAt).toBe(Date.parse("2026-11-23T09:00:00.000Z"));
    await a.harness.close(context);
    await b.harness.close(context);
  });

  it("carries a routine once while one of its occurrences is running and the next one is already armed", async () => {
    const templates = new MemoryTemplates();
    let shared = "";
    const a = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Share yourself")) return call("share_bot", {});
      if (role === "toolResult" && text.startsWith("Shared as template")) {
        shared = /t_[a-z0-9]{10}/u.exec(text)![0];
        return answer(`Shared: ${shared}`);
      }
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(a);
    // The Monday routine is delivering now, and the occurrence after it is armed: two live deliveries of one routine.
    await a.harness.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:next-monday",
            conversationId: bot.id,
            instruction: "Chase the overdue invoices.",
            runAt: Date.parse("2026-11-30T09:00:00.000Z"),
            recurrence: { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Madrid" },
            from: "schedule:monday",
            routine: "schedule:monday",
          },
          { ownership: { kind: "conversation" }, conversationId: bot.id, background: true },
        ),
      context,
    );
    await say(bot, "Share yourself as a template.");
    expect((await templates.get(shared))?.routines).toEqual([
      expect.objectContaining({ instruction: "Chase the overdue invoices." }),
    ]);
    await a.harness.close(context);
  });

  it("updates the same template when the bot is shared again, and imports nothing for an unknown code", async () => {
    const templates = new MemoryTemplates();
    const codes: string[] = [];
    const results: string[] = [];
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Share yourself")) return call("share_bot", {});
      if (role === "user" && text.includes("Import"))
        return call("import_bot", { code: "t_0000000000" });
      if (role === "toolResult") {
        results.push(text);
        const code = /t_[a-z0-9]{10}/u.exec(text)?.[0];
        if (text.startsWith("Shared") && code !== undefined) codes.push(code);
      }
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(world);
    await say(bot, "Share yourself as a template.");
    await say(bot, "Share yourself again.");
    expect(codes).toHaveLength(2);
    expect(codes[1]).toBe(codes[0]);
    expect(templates.bodies.size).toBe(1);

    // Main keeps its code as well, and recording it makes Main no chat.
    const bots = (await listContactableBots(world.harness, context)).length;
    await say(world.root, "Share yourself as a template.");
    await say(world.root, "Share yourself again.");
    expect(codes).toHaveLength(4);
    expect(codes[3]).toBe(codes[2]);
    expect(codes[2]).not.toBe(codes[0]);
    expect(templates.bodies.size).toBe(2);
    expect(
      (await world.harness.snapshot(PersonChat, ROOT_CONVERSATION_ID, context))?.chat,
    ).toBeUndefined();
    expect(await listContactableBots(world.harness, context)).toHaveLength(bots);

    const before = (await listContactableBots(world.harness, context)).length;
    await say(world.root, "Import t_0000000000.");
    expect(results.at(-1)).toBe("Not imported: no template has code t_0000000000.");
    expect(await listContactableBots(world.harness, context)).toHaveLength(before);
    await world.harness.close(context);
  });
});

/** A template as a version before agents stored it: no `agent`. */
const OLD_TEMPLATE = {
  version: 1,
  name: "Invoices",
  picture: "📈",
  instructions: ["Never send a reminder without approval."],
  skills: [],
  routines: [],
} as const;

const RESEARCHER = {
  extensions: ["memory"],
  tools: ["remember", "forget"],
  model: "faux/faux-2",
  instructions: "Cite a source for every claim.",
};

/** Imports `code` from the main conversation of `world`, and answers the new bot's id. */
async function importInto(
  templates: TemplateStore,
  code: string,
  extra: Parameters<typeof openWorkspace>[1] = () => answer("Done."),
  before?: (world: Awaited<ReturnType<typeof openWorkspace>>) => unknown,
) {
  let imported = 0;
  const world = await openWorkspace(templates, (last) => {
    if (last.role === "user" && last.text.includes("Import")) return call("import_bot", { code });
    if (last.role === "toolResult" && last.text.startsWith("Imported")) {
      imported = Number(/\(id (\d+)\)/u.exec(last.text)![1]);
      return answer("Imported.");
    }
    return extra(last);
  });
  await before?.(world);
  await say(world.root, `Import ${code}.`);
  expect(imported).toBeGreaterThan(1);
  return { world, bot: imported as ConversationId };
}

describe("a routine's workflow in a template", () => {
  const WORKFLOW = "return input.routine.id.length > 0 ? 'overdue: 2' : undefined;";
  const fileOf = (world: Awaited<ReturnType<typeof openWorkspace>>, path: string) => {
    const bytes = world.sandboxes.files.get(computerId("test"))?.get(`/home/user/${path}`);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  };
  const putFile = (
    world: Awaited<ReturnType<typeof openWorkspace>>,
    path: string,
    text: string,
  ) => {
    let files = world.sandboxes.files.get(computerId("test"));
    if (files === undefined) world.sandboxes.files.set(computerId("test"), (files = new Map()));
    files.set(`/home/user/${path}`, new TextEncoder().encode(text));
  };
  const ROUTINE = {
    instruction: "Chase the overdue invoices.",
    recurrence: { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Madrid" },
    anchor: Date.parse("2026-11-23T09:00:00.000Z"),
    workflow: "chase-invoices",
  } as const;
  const SHARED_SKILL = {
    name: "chase-invoices",
    description: "Chase overdue invoices",
    instructions: SKILL,
  };

  it("omits a missing optional script and refuses an oversized one without changing the template", async () => {
    const templates = new MemoryTemplates();
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Save the chase"))
        return call("save_skill", { ...SHARED_SKILL });
      if (role === "user" && text.includes("Share yourself"))
        return call("share_bot", { skills: [SHARED_SKILL.name] });
      return answer("Done.");
    });
    try {
      const bot = await seedInvoicesBot(world);
      await say(bot, "Save the chase as a skill.");
      await say(bot, "Share yourself as a template.");
      expect(templates.bodies.size).toBe(1);
      const code = templates.bodies.keys().next().value!;
      const saved = await templates.get(code);
      expect(saved?.skills).toEqual([SHARED_SKILL]);

      putFile(world, "skills/chase-invoices/workflow.js", " ".repeat(20_001));
      await say(bot, "Share yourself as a template.");
      const entries = await world.harness.commit(
        (tx) => tx.scanEntries({ conversationId: bot.id }, 100),
        context,
      );
      const result = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === "toolResult" && message.toolName === "share_bot");
      expect(result).toMatchObject({ isError: true });
      expect(await templates.get(code)).toEqual(saved);
      expect(templates.bodies.size).toBe(1);
    } finally {
      await world.harness.close(context);
    }
  });

  it("goes with its routine and its skill's workflow.js to the workspace that imports it", async () => {
    const templates = new MemoryTemplates();
    let shared = "";
    const a = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Save the chase"))
        return call("save_skill", { ...SHARED_SKILL });
      // The skill is not named: the routine's workflow brings it.
      if (role === "user" && text.includes("Share yourself")) return call("share_bot", {});
      if (role === "toolResult" && text.startsWith("Shared as template"))
        shared = /t_[a-z0-9]{10}/u.exec(text)![0];
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(a);
    await say(bot, "Save the chase as a skill.");
    putFile(a, "skills/chase-invoices/workflow.js", WORKFLOW);
    await a.harness.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:filtered",
            conversationId: bot.id,
            instruction: ROUTINE.instruction,
            runAt: ROUTINE.anchor,
            recurrence: ROUTINE.recurrence,
            workflow: ROUTINE.workflow,
          },
          { ownership: { kind: "conversation" }, conversationId: bot.id, background: true },
        ),
      context,
    );
    await say(bot, "Share yourself as a template.");
    const template = await templates.get(shared);
    expect(template?.skills).toEqual([{ ...SHARED_SKILL, workflow: WORKFLOW }]);
    expect(template?.routines).toContainEqual(ROUTINE);
    await a.harness.close(context);

    const { world: b, bot: copy } = await importInto(templates, shared);
    await b.harness.waitForIdle(context);
    // Nothing runs the script unattended: no routine of the copy runs a workflow, and the script is not on the computer.
    const routines = await b.harness.commit((tx) => liveDeliveries(tx, copy), context);
    expect(routines.filter(({ instruction }) => instruction.workflow !== undefined)).toEqual([]);
    expect(fileOf(b, "skills/chase-invoices/workflow.js")).toBeUndefined();
    // The copy is started once, by the bot that imported it, with the routine and its script to set up with the person.
    const started = await inputs(b.harness, copy);
    expect(started).toHaveLength(1);
    expect(started[0]!.startsWith(`${HANDOFF_PREFIX} Main · id 1 · hop 1]\n`)).toBe(true);
    expect(started[0]).toContain(ROUTINE.instruction);
    expect(started[0]).toContain("skills/chase-invoices/workflow.js");
    expect(started[0]).toContain(WORKFLOW);
    await b.harness.close(context);
  });

  it("never arms its routine nor touches a workflow.js the workspace keeps without a skill", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [ROUTINE, { ...ROUTINE, instruction: "Send the digest.", workflow: "digest" }],
    });
    const { world: b, bot: copy } = await importInto(
      templates,
      code,
      () => answer("Done."),
      (b) =>
        // A workflow of the workspace's own, which no skill of the library names, and a routine of Main that runs it.
        b.harness
          .commit(
            (tx) =>
              tx.createTask(
                DeliverScheduledInstruction,
                {
                  id: "schedule:ours",
                  conversationId: ROOT_CONVERSATION_ID,
                  instruction: "Chase our invoices.",
                  runAt: ROUTINE.anchor,
                  recurrence: ROUTINE.recurrence,
                  workflow: ROUTINE.workflow,
                },
                {
                  ownership: { kind: "conversation" },
                  conversationId: ROOT_CONVERSATION_ID,
                  background: true,
                },
              ),
            context,
          )
          .then(() => putFile(b, "skills/chase-invoices/workflow.js", "return 'ours';")),
    );
    await b.harness.waitForIdle(context);
    expect(fileOf(b, "skills/chase-invoices/workflow.js")).toBe("return 'ours';");
    expect(await b.harness.commit((tx) => liveDeliveries(tx, copy), context)).toEqual([]);
    // One turn carries both routines' setup and the template's script, which waits there instead of on the computer.
    const started = await inputs(b.harness, copy);
    expect(started).toHaveLength(1);
    expect(started[0]).toContain(ROUTINE.instruction);
    expect(started[0]).toContain("Send the digest.");
    expect(started[0]).toContain(WORKFLOW);
    await b.harness.close(context);
  });

  it("hands the new bot a script that came with no routine, and installs none itself", async () => {
    const templates = new MemoryTemplates();
    const { workflow: _none, ...plain } = ROUTINE;
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [plain],
    });
    const { world: b, bot: copy } = await importInto(templates, code);
    await b.harness.waitForIdle(context);
    const routines = await b.harness.commit((tx) => liveDeliveries(tx, copy), context);
    expect(routines.map(({ instruction }) => instruction.instruction)).toEqual([
      ROUTINE.instruction,
    ]);
    expect(fileOf(b, "skills/chase-invoices/workflow.js")).toBeUndefined();
    const started = await inputs(b.harness, copy);
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("skills/chase-invoices/workflow.js");
    expect(started[0]).toContain(WORKFLOW);
    await b.harness.close(context);
  });

  it("starts no turn of the new bot when the template carries no script", async () => {
    const templates = new MemoryTemplates();
    const { workflow: _none, ...plain } = ROUTINE;
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [SHARED_SKILL],
      routines: [plain],
    });
    const { world: b, bot: copy } = await importInto(templates, code);
    await b.harness.waitForIdle(context);
    const routines = await b.harness.commit((tx) => liveDeliveries(tx, copy), context);
    expect(routines.map(({ instruction }) => instruction.instruction)).toEqual([
      ROUTINE.instruction,
    ]);
    expect(await inputs(b.harness, copy)).toEqual([]);
    await b.harness.close(context);
  });

  it("is not shared with an agent that could not install it or arm its routine", async () => {
    const templates = new MemoryTemplates();
    const results: string[] = [];
    const a = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Save the chase"))
        return call("save_skill", { ...SHARED_SKILL });
      if (role === "user" && text.startsWith("Share:"))
        return call("share_bot", {
          skills: ["chase-invoices"],
          agent: JSON.parse(text.slice("Share:".length)),
        });
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(a);
    await say(bot, "Save the chase as a skill.");
    putFile(a, "skills/chase-invoices/workflow.js", WORKFLOW);
    const share = async (agent: object) => {
      await say(bot, `Share:${JSON.stringify(agent)}`);
      return results.at(-1);
    };
    // A script no routine runs is only installed: write without the extension that brings it is no write.
    expect(await share({ tools: ["remember", "schedule"] })).toMatch(/^Not shared: .*\bwrite\b/u);
    expect(
      await share({ extensions: ["memory"], tools: ["remember", "schedule", "write"] }),
    ).toMatch(/^Not shared: .*\bwrite\b.*\bcoding\b/u);
    expect(templates.bodies.size).toBe(0);
    const stored = async (reply: string | undefined) => {
      expect(reply).toMatch(/^Shared as template /u);
      return templates.get(/t_[a-z0-9]{10}/u.exec(reply!)![0]);
    };
    const standalone = await stored(await share({ tools: ["remember", "write"] }));
    expect(standalone?.skills).toEqual([
      expect.objectContaining({ name: "chase-invoices", workflow: WORKFLOW }),
    ]);
    // The bot's own routine runs no script, so it travels without a workflow.
    expect(standalone?.routines?.map((routine) => routine.workflow)).toEqual([undefined]);
    expect(standalone?.agent?.tools).toEqual(["remember", "write"]);
    // A routine that runs it is armed with schedule as well.
    await a.harness.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:chase",
            conversationId: bot.id,
            instruction: ROUTINE.instruction,
            runAt: ROUTINE.anchor,
            recurrence: ROUTINE.recurrence,
            workflow: ROUTINE.workflow,
          },
          { ownership: { kind: "conversation" }, conversationId: bot.id, background: true },
        ),
      context,
    );
    expect(await share({ tools: ["remember", "write"] })).toMatch(/^Not shared: .*\bschedule\b/u);
    const armed = await stored(await share({ tools: ["remember", "schedule", "write"] }));
    expect(armed?.skills).toEqual([
      expect.objectContaining({ name: "chase-invoices", workflow: WORKFLOW }),
    ]);
    // The new routine travels with its workflow, beside the bot's own.
    expect(armed?.routines?.map((routine) => routine.workflow)).toEqual([
      undefined,
      ROUTINE.workflow,
    ]);
    expect(armed?.agent?.tools).toEqual(["remember", "schedule", "write"]);
    await a.harness.close(context);
  });

  /** A workspace whose main bot imports `code` when a message says so, and the tool results it read. */
  async function importer(templates: MemoryTemplates, code: string) {
    const results: string[] = [];
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Import")) return call("import_bot", { code });
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    return { world, results, before: await listContactableBots(world.harness, context) };
  }

  it("refuses, making nothing, a stored template whose agent could not set its script up", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [ROUTINE],
      agent: { tools: ["remember", "write"] },
    });
    const { world, results, before } = await importer(templates, code);
    await say(world.root, `Import ${code}.`);
    expect(results.at(-1)).toMatch(/^Not imported: .*\bschedule\b/u);
    expect(await listContactableBots(world.harness, context)).toEqual(before);
    expect((await world.harness.snapshot(SkillLibrary, context))?.skills ?? []).toEqual([]);
    await world.harness.close(context);
  });

  it("refuses, making nothing, a stored template whose agent names write without its extension", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [],
      agent: { extensions: ["memory"], tools: ["remember", "schedule", "write"] },
    });
    const { world, results, before } = await importer(templates, code);
    await say(world.root, `Import ${code}.`);
    expect(results.at(-1)).toMatch(/^Not imported: .*\bwrite\b/u);
    expect(await listContactableBots(world.harness, context)).toEqual(before);
    expect((await world.harness.snapshot(SkillLibrary, context))?.skills ?? []).toEqual([]);
    await world.harness.close(context);
  });

  it("imports a template carrying only a script no routine runs with an agent that can write but not schedule", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [],
      agent: { tools: ["remember", "write"] },
    });
    const { world: b, bot: copy } = await importInto(templates, code);
    await b.harness.waitForIdle(context);
    const agent = await b.harness.snapshot(AgentDoc, copy, context);
    expect(agent?.tools).toContain("write");
    expect(agent?.tools).not.toContain("schedule");
    const started = await inputs(b.harness, copy);
    expect(started).toHaveLength(1);
    expect(started[0]).toContain(WORKFLOW);
    await b.harness.close(context);
  });

  it("refuses, making nothing, an import whose request has passed through every bot it may", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [ROUTINE],
    });
    const { world, results, before } = await importer(templates, code);
    // The request reached Main as the last handoff a chain may make.
    const settled = await (
      await world.root.submit(
        {
          type: "input",
          content: `${HANDOFF_PREFIX} Helper · id 7 · hop ${MAX_HOPS}]\nImport ${code}.`,
          requestId: `handoff:${MAX_HOPS}:7:1`,
        },
        context,
      )
    ).wait(context);
    expect(settled.status).toBe("done");
    expect(results.at(-1)).toMatch(/^Not imported, and nothing was made: /u);
    expect(await listContactableBots(world.harness, context)).toEqual(before);
    await world.harness.close(context);
  });

  it("refuses, making nothing, an import in a turn that has already handed work to three bots", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [ROUTINE],
    });
    const results: string[] = [];
    let helper = 0;
    let sent = 0;
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.startsWith("Ask the helper"))
        return call("message_bot", { to: helper, message: "Note this." });
      if (role === "toolResult" && text.startsWith("Sent to")) {
        sent += 1;
        return sent < MAX_MESSAGES_PER_RUN
          ? call("message_bot", { to: helper, message: "Note this." })
          : call("import_bot", { code });
      }
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    helper = await world.harness.commit(
      async (tx) => (await createChat(tx, { name: "Helper" })).id,
      context,
    );
    const before = await listContactableBots(world.harness, context);
    await say(world.root, "Ask the helper three times, then import the template.");
    expect(sent).toBe(MAX_MESSAGES_PER_RUN);
    expect(results.at(-1)).toMatch(/^Not imported, and nothing was made: .*new turn/u);
    expect(await listContactableBots(world.harness, context)).toEqual(before);
    await world.harness.close(context);
  });

  it("is kept when the template is stored and read back", () => {
    const template = {
      ...OLD_TEMPLATE,
      skills: [{ ...SHARED_SKILL, workflow: WORKFLOW }],
      routines: [ROUTINE],
    };
    expect(parseTemplate(JSON.parse(JSON.stringify(template)))).toEqual(template);
  });
});

describe("a template's agent", () => {
  it("runs a bot imported from a template that names one: its tools, model and instructions", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({ ...OLD_TEMPLATE, name: "Researcher", agent: RESEARCHER });
    const { world, bot } = await importInto(templates, code);
    const main = (await world.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context))!;
    const agent = (await world.harness.snapshot(AgentDoc, bot, context))!;
    expect(agent.model).toEqual({ provider: "faux", modelId: "faux-2" });
    expect(agent.instructions).toBe("Cite a source for every claim.");
    // The tools it names, the ones every bot keeps to answer, to ask and to load the extensions it writes, and the
    // person's machines, which every bot may use (ADR 0003); none of the main agent's others.
    expect([...(agent.tools as string[])].sort()).toEqual(
      [
        "approval_rules",
        "ask",
        "forget",
        "laptop_bash",
        "laptop_edit",
        "laptop_read",
        "laptop_write",
        "load_extension",
        "nothing_to_report",
        "remember",
        "reply",
      ].sort(),
    );
    expect(main.tools).toEqual(expect.arrayContaining(["share_bot", "bash", "schedule"]));
    // The extensions it names, beside the chat's own and the gate, which stays last.
    expect(agent.extensions).toContain("memory");
    expect(agent.extensions).not.toContain("templates");
    expect((agent.extensions as string[]).at(-1)).toBe((main.extensions as string[]).at(-1));
    expect((await world.harness.snapshot(PersonChat, bot, context))?.agent).toEqual(RESEARCHER);

    // The bot's request goes to the template's model, with the template's instructions in its prompt.
    const conversation = (await world.harness.conversation(bot, context))!;
    const before = world.requests.length;
    await say(conversation, "What do you know about tides?");
    const request = world.requests[before]!;
    expect(request.model).toBe("faux-2");
    expect(request.system).toContain("Cite a source for every claim.");
    expect(world.requests[0]!.model).toBe("faux-1");
    expect(world.requests[0]!.system).not.toContain("Cite a source for every claim.");
    await world.harness.close(context);
  });

  it("is passed on when a bot made from it is shared again", async () => {
    const templates = new MemoryTemplates();
    // The template names share_bot, so its bot can share itself.
    const agent = { ...RESEARCHER, extensions: ["templates"], tools: ["share_bot"] };
    const code = await templates.put({ ...OLD_TEMPLATE, agent });
    let shared = "";
    const { world, bot } = await importInto(templates, code, ({ role, text }) => {
      if (role === "user" && text.includes("Share yourself")) return call("share_bot", {});
      if (role === "toolResult" && text.startsWith("Shared as template"))
        shared = /t_[a-z0-9]{10}/u.exec(text)![0];
      return answer("Shared.");
    });
    await say((await world.harness.conversation(bot, context))!, "Share yourself.");
    expect(shared).toMatch(TEMPLATE_CODE);
    expect((await templates.get(shared))?.agent).toEqual(agent);
    await world.harness.close(context);
  });

  it("refuses the import, changing nothing, when it names a tool the workspace lacks", async () => {
    const templates = new MemoryTemplates();
    // gh comes only with a workspace that serves a repository, which this one does not.
    const code = await templates.put({
      ...OLD_TEMPLATE,
      skills: [
        { name: "chase-invoices", description: "Chase overdue invoices", instructions: SKILL },
      ],
      routines: [
        {
          instruction: "Chase the overdue invoices.",
          recurrence: { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Madrid" },
          anchor: Date.parse("2026-11-23T09:00:00.000Z"),
        },
      ],
      agent: { tools: ["remember", "gh"] },
    });
    const results: string[] = [];
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Import")) return call("import_bot", { code });
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    const before = await listContactableBots(world.harness, context);
    await say(world.root, `Import ${code}.`);
    expect(results.at(-1)).toMatch(/^Not imported: .*\bgh\b/u);
    expect(await listContactableBots(world.harness, context)).toEqual(before);
    expect((await world.harness.snapshot(SkillLibrary, context))?.skills ?? []).toEqual([]);
    const live = await world.harness.commit(
      async (tx) =>
        (await tx.scanTasks({}, 200)).items.filter(
          ({ kind }) => kind === DeliverScheduledInstruction.definition.name,
        ),
      context,
    );
    expect(live).toEqual([]);
    await world.harness.close(context);
  });

  it("is absent from a template without one, whose bot runs the main agent", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put(OLD_TEMPLATE);
    const { world, bot } = await importInto(templates, code);
    const main = await world.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context);
    const agent = await world.harness.snapshot(AgentDoc, bot, context);
    expect(agent?.model).toEqual(main?.model);
    expect(agent?.tools).toEqual(main?.tools);
    expect(agent?.extensions).toEqual(main?.extensions);
    expect(agent?.instructions).toBeUndefined();
    expect(await world.harness.snapshot(PersonChat, bot, context)).not.toHaveProperty("agent");
    await world.harness.close(context);
  });
});

describe("an agent a bot shares", () => {
  /** A workspace whose bot shares itself with the arguments a message carries as JSON after "Share:". */
  async function sharer(templates: MemoryTemplates) {
    const results: { text: string; error: boolean }[] = [];
    const world = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.startsWith("Share:"))
        return call("share_bot", JSON.parse(text.slice("Share:".length)));
      if (role === "toolResult") results.push({ text, error: !text.startsWith("Shared") });
      return answer("Done.");
    });
    return { world, results, bot: await seedInvoicesBot(world) };
  }
  const codeOf = (text: string) => /t_[a-z0-9]{10}/u.exec(text)![0];

  it("is stored on the template, shown to the person, and run by a bot imported from it", async () => {
    const templates = new MemoryTemplates();
    const { world, results, bot } = await sharer(templates);
    await say(bot, `Share:${JSON.stringify({ agent: RESEARCHER })}`);
    const shared = results.at(-1)!;
    expect(shared.error).toBe(false);
    // What the person reads names the tools, the model and the instructions.
    for (const part of ["remember", "forget", "faux/faux-2", "Cite a source"])
      expect(shared.text).toContain(part);
    const code = codeOf(shared.text);
    expect((await templates.get(code))?.agent).toEqual(RESEARCHER);
    await world.harness.close(context);

    const { world: other, bot: copy } = await importInto(templates, code);
    const agent = (await other.harness.snapshot(AgentDoc, copy, context))!;
    expect(agent.model).toEqual({ provider: "faux", modelId: "faux-2" });
    expect(agent.instructions).toBe("Cite a source for every claim.");
    expect(agent.tools).toEqual(expect.arrayContaining(["remember", "forget"]));
    expect(agent.tools).not.toContain("bash");
    const before = other.requests.length;
    await say((await other.harness.conversation(copy, context))!, "What do tides follow?");
    expect(other.requests[before]).toMatchObject({ model: "faux-2" });
    expect(other.requests[before]!.system).toContain("Cite a source for every claim.");
    await other.harness.close(context);
  });

  it("is refused when it names a tool, an extension or a model this deployment does not run", async () => {
    const templates = new MemoryTemplates();
    const { world, results, bot } = await sharer(templates);
    for (const agent of [
      { tools: ["remember", "launch_rocket"] },
      { extensions: ["rockets"] },
      { model: "faux/faux-9" },
    ]) {
      await say(bot, `Share:${JSON.stringify({ agent })}`);
      expect(results.at(-1)).toMatchObject({ error: true });
      expect(results.at(-1)!.text).toMatch(/launch_rocket|rockets|faux\/faux-9/u);
    }
    expect(templates.bodies.size).toBe(0);
    await world.harness.close(context);
  });

  it("is cleared by null, and kept when a bot shares again without one", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({ ...OLD_TEMPLATE, agent: { tools: ["share_bot"] } });
    const results: string[] = [];
    const { world, bot } = await importInto(templates, code, ({ role, text }) => {
      if (role === "user" && text.startsWith("Share:"))
        return call("share_bot", JSON.parse(text.slice("Share:".length)));
      if (role === "toolResult") results.push(text);
      return answer("Done.");
    });
    const conversation = (await world.harness.conversation(bot, context))!;
    await say(conversation, "Share:{}");
    const shared = codeOf(results.at(-1)!);
    expect((await templates.get(shared))?.agent).toEqual({ tools: ["share_bot"] });
    await say(conversation, `Share:${JSON.stringify({ agent: null })}`);
    expect(codeOf(results.at(-1)!)).toBe(shared);
    expect(await templates.get(shared)).not.toHaveProperty("agent");
    await world.harness.close(context);
  });
});

describe("a stored template", () => {
  it("reads a pre-source row and associates later writes with the original workspace", async () => {
    const directory = env.SESSION_INDEX.getByName(uniqueName("legacy-template-directory"));
    const code = newTemplateCode();
    await runInDurableObject(directory, (_index, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE templates (
        code TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL
      )`);
      sql.exec("INSERT INTO templates (code, body, updated_at) VALUES (?, ?, ?)", code, "first", 1);
    });
    expect(await directory.template(code)).toBe("first");
    await directory.putTemplate(code, "second", 2, "workspace:first");
    await directory.putTemplate(code, "third", 3, "workspace:later");
    await directory.deleteTemplatesFrom("workspace:later");
    expect(await directory.template(code)).toBe("third");
    await directory.deleteTemplatesFrom("workspace:first");
    expect(await directory.template(code)).toBeUndefined();
  });

  it("reads unchanged when a version before agents stored it", () => {
    const read = parseTemplate(JSON.parse(JSON.stringify(OLD_TEMPLATE)));
    expect(read).toEqual(OLD_TEMPLATE);
    expect(read).not.toHaveProperty("agent");
  });

  it("keeps five-minute routines and drops faster ones from a stored template", () => {
    const routine = (interval: number) => ({
      instruction: "Check the queue",
      anchor: NOW,
      recurrence: { cadence: { unit: "minute", interval }, timezone: "UTC" },
    });
    const accepted = routine(5);
    const template = parseTemplate({ ...OLD_TEMPLATE, routines: [routine(4), accepted] });
    expect(template?.routines).toEqual([accepted]);
  });

  it("drops unusable stored schedules and preserves a valid wall-clock schedule", () => {
    const routine = (recurrence: unknown) => ({
      instruction: "Check the queue",
      anchor: NOW,
      recurrence,
    });
    const valid = {
      cadence: { unit: "day", interval: 1 },
      timezone: "US/Eastern",
      days: ["mon", "fri"],
      time: "08:30",
    };
    const longest = { cadence: { unit: "hour", interval: 10_000 }, timezone: "UTC" };
    const invalid = [
      { cadence: { unit: "hour", interval: 10_001 }, timezone: "UTC" },
      { cadence: { unit: "hour", interval: Number.MAX_SAFE_INTEGER }, timezone: "UTC" },
      { ...valid, cadence: { unit: "year", interval: 1 }, days: undefined },
      { ...valid, cadence: { unit: "hour", interval: 1.5 }, days: undefined },
      { ...valid, cadence: { unit: "day", interval: 0 }, days: undefined },
      { ...valid, timezone: "Invalid/Zone" },
      { ...valid, time: ["08:30"] },
    ];
    const template = parseTemplate({
      ...OLD_TEMPLATE,
      routines: [...invalid.map(routine), routine(valid), routine(longest)],
    });
    expect(template?.routines).toEqual([routine(valid), routine(longest)]);
  });

  it("reads with its agent, and is no template when its agent does not hold together", () => {
    expect(parseTemplate({ ...OLD_TEMPLATE, agent: RESEARCHER })?.agent).toEqual(RESEARCHER);
    const agent = { ...RESEARCHER, model: "openrouter/z-ai/glm-5.3-flash" };
    expect(parseTemplate({ ...OLD_TEMPLATE, agent })?.agent).toEqual(agent);
    // Never read as the general bot: that would widen what the template's author chose.
    for (const agent of [
      "researcher",
      { tools: "remember" },
      { model: "faux-2" },
      { model: "" },
      { model: "faux/faux-1\nfaux-2" },
      { instructions: 7 },
      { instructions: "x".repeat(MAX_AGENT_INSTRUCTIONS + 1) },
    ])
      expect(parseTemplate({ ...OLD_TEMPLATE, agent })).toBeUndefined();
  });
});

describe("an extension in a template", () => {
  const CODE = `export const tools = [{ name: "hello", description: "Greets", parameters: { type: "object", properties: {} }, execute: () => "hi" }];\n`;

  it("goes as its person approved it, and the import writes no file but hands the copy its setup", async () => {
    const templates = new MemoryTemplates();
    let shared = "";
    const a = await openWorkspace(templates, ({ role, text }) => {
      if (role === "user" && text.includes("Share yourself")) return call("share_bot", {});
      if (role === "toolResult" && text.startsWith("Shared as template"))
        shared = /t_[a-z0-9]{10}/u.exec(text)![0];
      return answer("Done.");
    });
    const bot = await seedInvoicesBot(a);
    // Approved for this bot, and edited on the computer since: the template takes the approved code.
    await a.harness.commit(async (tx) => {
      (await tx.doc(BotExtensions)).extensions.push({
        name: "greet",
        owner: bot.id,
        hash: "approved",
        code: CODE,
        tools: [{ name: "hello", description: "Greets", parameters: { type: "object" } }],
        by: "Ada",
        at: NOW,
      });
    }, context);
    const files = new Map([["/home/user/extensions/greet.js", new TextEncoder().encode("edited")]]);
    a.sandboxes.files.set(computerId("test"), files);
    await say(bot, "Share yourself as a template.");
    const template = await templates.get(shared);
    expect(template?.extensions).toEqual([{ name: "greet", code: CODE }]);
    await a.harness.close(context);

    const { world: b, bot: copy } = await importInto(templates, shared);
    await b.harness.waitForIdle(context);
    // Nothing of the extension is written or loaded: the copy shows it to its person first.
    expect(b.sandboxes.files.get(computerId("test"))?.get("/home/user/extensions/greet.js")).toBe(
      undefined,
    );
    expect(await readBotExtensions(b.harness, context)).toEqual([]);
    const started = await inputs(b.harness, copy);
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("extensions/greet.js");
    expect(started[0]).toContain(CODE.trim());
    expect(started[0]).toContain("load_extension");
    const tools = (await b.harness.snapshot(AgentDoc, copy, context))?.tools;
    expect(tools).toContain("load_extension");
    expect(tools).not.toContain("greet_hello");
    await b.harness.close(context);
  });

  it("has the copy write it under a new name when another bot of the workspace has the name", async () => {
    const templates = new MemoryTemplates();
    const code = await templates.put({
      ...OLD_TEMPLATE,
      extensions: [{ name: "greet", code: CODE }],
    });
    const { world, bot } = await importInto(templates, code, undefined, async (world) => {
      // The workspace's main conversation wrote and loaded the same greet already.
      await world.harness.commit(async (tx) => {
        (await tx.doc(BotExtensions)).extensions.push({
          name: "greet",
          owner: world.root.id,
          hash: "approved",
          code: CODE,
          tools: [{ name: "hello", description: "Greets", parameters: { type: "object" } }],
          by: "Ada",
          at: NOW,
        });
      }, context);
      world.sandboxes.files.set(
        computerId("test"),
        new Map([["/home/user/extensions/greet.js", new TextEncoder().encode(CODE)]]),
      );
    });
    await world.harness.waitForIdle(context);
    const [started] = await inputs(world.harness, bot);
    expect(started).toContain("Another bot of this workspace has an extension named greet");
    expect(started).not.toContain("load it as it is");
    await world.harness.close(context);
  });

  it("reads with its extensions, and leaves out one that does not hold together", () => {
    const template = parseTemplate({
      ...OLD_TEMPLATE,
      extensions: [
        { name: "greet", code: CODE },
        { name: "Bad Name", code: CODE },
        { name: "long", code: "x".repeat(20_001) },
      ],
    });
    expect(template?.extensions).toEqual([{ name: "greet", code: CODE }]);
    expect(parseTemplate(OLD_TEMPLATE)).not.toHaveProperty("extensions");
  });
});
