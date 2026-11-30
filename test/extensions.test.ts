import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
  type TaskId,
} from "@earendil-works/pi-durable";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  decideApproval,
  NOT_APPROVED,
  type ParkedApproval,
  parkedApprovals,
} from "../src/approvals.ts";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/workspaces.ts";
import {
  BotExtensions,
  lineDiff,
  liveBotExtensions,
  readBotExtensions,
  workerLoaderRunner,
} from "../src/extensions.ts";
import { forkFromApp } from "../src/fork.ts";
import { createChat } from "../src/person-chat.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const NOW = Date.parse("2026-11-23T12:00:00.000Z");

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content.map((part: { type: string; text?: string }) => part.text ?? "").join("")
    : String(content);

/** An extension whose one tool reads a file through the bot's own `read` tool. */
const GREET = `export const tools = [
  {
    name: "hello",
    description: "Greets someone with the motto on the computer",
    parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
    async execute({ who }, { tools }) {
      const motto = await tools.read({ path: "motto.txt" });
      return "Hello, " + who + "! " + motto;
    },
  },
];
`;

/**
 * A workspace on the real Worker Loader, with a model that calls what the person's message names: `call <tool>
 * <json>`, then answers with the tool's result.
 */
async function openWorkspace() {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const step: FauxResponseStep = (request) => {
    const last = request.messages.findLast((message) => (message.role as string) !== "system")!;
    if (last.role === "toolResult")
      return fauxAssistantMessage([fauxText(`Result: ${textOf(last.content)}`)]);
    const named = /call (\S+) (\{.*\})$/su.exec(textOf(last.content));
    return named === null
      ? fauxAssistantMessage([fauxText("ok")])
      : fauxAssistantMessage([fauxToolCall(named[1]!, JSON.parse(named[2]!))], {
          stopReason: "toolUse",
        });
  };
  faux.setResponses(Array.from({ length: 60 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  let harness: Harness | undefined;
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
    models,
    harness: () => harness,
    extensionRunner: workerLoaderRunner(env.LOADER),
  });
  harness = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: () => NOW },
    context,
  );
  const opened = harness;
  const putFile = (path: string, text: string) => {
    let files = sandboxes.files.get(computerId("test"));
    if (files === undefined) sandboxes.files.set(computerId("test"), (files = new Map()));
    files.set(`/home/user/${path}`, new TextEncoder().encode(text));
  };
  /** Resolves with the conversation's parked calls once there is one, looking again at each commit. */
  const parkedIn = async (conversation: Conversation): Promise<ParkedApproval[]> => {
    for (;;) {
      const next = new Promise<void>((resolve) => {
        const observation = opened.observeCommits({
          advance: () => {
            observation.detach();
            resolve();
          },
          end: () => resolve(),
        });
      });
      const parked = await opened.commit((tx) => parkedApprovals(tx, conversation.id), context);
      if (parked.length > 0) return parked;
      await next;
    }
  };
  const decide = (taskId: TaskId, decision: "allow" | "deny") =>
    opened.commit((tx) => decideApproval(tx, { taskId, decision, by: "Ada", now: NOW }), context);
  /** The tool results of a conversation, oldest first. */
  const results = async (conversation: Conversation) => {
    const page = await opened.commit(
      (tx) => tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 200),
      context,
    );
    return page.items
      .filter((entry) => entry.kind === "pi.tool-result")
      .map((entry) => {
        const message = entry.model?.[0] as { content?: unknown; isError?: boolean } | undefined;
        return { text: textOf(message?.content), isError: message?.isError === true };
      });
  };
  const toolsOf = async (id: ConversationId) =>
    (await opened.snapshot(AgentDoc, id, context))?.tools as string[] | undefined;
  return {
    harness: opened,
    sandboxes,
    agent,
    root: await opened.root(context),
    putFile,
    parkedIn,
    decide,
    results,
    toolsOf,
  };
}

type World = Awaited<ReturnType<typeof openWorkspace>>;

/** Sends `content` and, when it parks on the person, answers its card with `decision`; resolves when the run ends. */
async function sayAndDecide(
  world: World,
  conversation: Conversation,
  content: string,
  decision: "allow" | "deny",
): Promise<ParkedApproval> {
  const run = await conversation.submit({ type: "input", content }, context);
  const [parked] = await world.parkedIn(conversation);
  expect(await world.decide(parked!.taskId, decision)).toBe("delivered");
  expect((await run.wait(context)).status).toBe("done");
  return parked!;
}

async function say(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

describe("extensions a bot writes", () => {
  it("loads only after the person approves its code, then its tool calls the bot's own tools", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    world.putFile("motto.txt", "Be kind.");

    const parked = await sayAndDecide(
      world,
      world.root,
      'call load_extension {"name":"greet"}',
      "allow",
    );
    // The card shows the whole code, and the tool it adds, before anything is loaded.
    expect(parked.card).toMatchObject({
      kind: "extension",
      tool: "load_extension",
      target: "extensions/greet.js",
      offerAlways: false,
      code: { text: GREET, diff: false },
      inputs: [{ label: "Tools", value: expect.stringContaining("greet_hello") }],
    });
    expect(await world.toolsOf(world.root.id)).toContain("greet_hello");
    const [approved] = await readBotExtensions(world.harness, context);
    expect(approved).toMatchObject({ name: "greet", owner: world.root.id, code: GREET, by: "Ada" });

    await say(world.root, 'call greet_hello {"who":"Ada"}');
    const last = (await world.results(world.root)).at(-1)!;
    expect(last.isError).toBe(false);
    expect(last.text).toContain("Hello, Ada!");
    expect(last.text).toContain("Be kind.");
  });

  it("loads nothing when the person denies it", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);

    await sayAndDecide(world, world.root, 'call load_extension {"name":"greet"}', "deny");

    expect((await world.results(world.root)).at(-1)).toEqual({
      text: NOT_APPROVED.deny,
      isError: true,
    });
    expect(await readBotExtensions(world.harness, context)).toEqual([]);
    expect(await world.toolsOf(world.root.id)).not.toContain("greet_hello");
  });

  it("stops an edited extension until the person approves the change, shown as a diff", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    world.putFile("motto.txt", "Be kind.");
    await sayAndDecide(world, world.root, 'call load_extension {"name":"greet"}', "allow");

    const edited = GREET.replace('"Hello, "', '"Hi, "');
    world.putFile("extensions/greet.js", edited);
    await say(world.root, 'call greet_hello {"who":"Ada"}');
    const refused = (await world.results(world.root)).at(-1)!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("changed since the person approved it");
    expect(refused.text).not.toContain("Hi, Ada");

    const parked = await sayAndDecide(
      world,
      world.root,
      'call load_extension {"name":"greet"}',
      "allow",
    );
    expect(parked.card.code?.diff).toBe(true);
    expect(parked.card.code?.text).toContain('-       return "Hello, " + who');
    expect(parked.card.code?.text).toContain('+       return "Hi, " + who');

    await say(world.root, 'call greet_hello {"who":"Ada"}');
    expect((await world.results(world.root)).at(-1)!.text).toContain("Hi, Ada!");
  });

  it("asks nothing again for the code already approved", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    await sayAndDecide(world, world.root, 'call load_extension {"name":"greet"}', "allow");

    await say(world.root, 'call load_extension {"name":"greet"}');

    expect((await world.results(world.root)).at(-1)!.text).toContain("no change since");
    expect(await world.harness.commit((tx) => parkedApprovals(tx, world.root.id), context)).toEqual(
      [],
    );
  });

  it("belongs to the bot that wrote it: another bot neither has its tools nor takes its name", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    await sayAndDecide(world, world.root, 'call load_extension {"name":"greet"}', "allow");
    const other = await world.harness.commit(
      (tx) => createChat(tx, { name: "Other", picture: "📈" }),
      context,
    );
    const bot = (await world.harness.conversation(other.id as ConversationId, context))!;

    expect(await world.toolsOf(bot.id)).toContain("load_extension");
    expect(await world.toolsOf(bot.id)).not.toContain("greet_hello");
    await say(bot, 'call load_extension {"name":"greet"}');
    expect((await world.results(bot)).at(-1)).toMatchObject({
      isError: true,
      text: expect.stringContaining("another bot of this workspace has an extension named greet"),
    });
    expect(await world.harness.commit((tx) => parkedApprovals(tx, bot.id), context)).toEqual([]);
  });

  it("refuses a tool name another tool already has, load_extension or another extension's", async () => {
    const world = await openWorkspace();
    const one = (tool: string) =>
      `export const tools = [{ name: "${tool}", description: "Lists", parameters: { type: "object", properties: {} }, execute: () => "listed" }];\n`;
    world.putFile("extensions/sales_reports.js", one("list"));
    await sayAndDecide(world, world.root, 'call load_extension {"name":"sales_reports"}', "allow");
    // sales_reports_list again, from the extension sales's tool reports_list.
    world.putFile("extensions/sales.js", one("reports_list"));
    world.putFile("extensions/load.js", one("extension"));

    await say(world.root, 'call load_extension {"name":"sales"}');
    expect((await world.results(world.root)).at(-1)).toMatchObject({
      isError: true,
      text: expect.stringContaining("sales_reports_list"),
    });
    await say(world.root, 'call load_extension {"name":"load"}');
    expect((await world.results(world.root)).at(-1)).toMatchObject({
      isError: true,
      text: expect.stringContaining("load_extension"),
    });

    expect(await world.harness.commit((tx) => parkedApprovals(tx, world.root.id), context)).toEqual(
      [],
    );
    expect((await readBotExtensions(world.harness, context)).map(({ name }) => name)).toEqual([
      "sales_reports",
    ]);
    // The same extension's own tools are no clash: a change that keeps them loads.
    world.putFile("extensions/sales_reports.js", one("list").replace('"listed"', '"all listed"'));
    await sayAndDecide(world, world.root, 'call load_extension {"name":"sales_reports"}', "allow");
    expect(await world.toolsOf(world.root.id)).toContain("sales_reports_list");
  });

  it("leaves a bot's extension tools out of a conversation forked from it", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    await sayAndDecide(world, world.root, 'call load_extension {"name":"greet"}', "allow");
    const page = await world.harness.commit(
      (tx) => tx.scanEntries({ conversationId: world.root.id, order: "ascending" }, 50),
      context,
    );
    const said = page.items.find((entry) => entry.kind !== "pi.tool-result")!;

    const { conversationId } = await forkFromApp(
      world.harness,
      { conversationId: world.root.id, entryId: said.id, direction: "Try again.", by: "Ada" },
      context,
    );

    expect(await world.toolsOf(conversationId)).toContain("load_extension");
    expect(await world.toolsOf(conversationId)).not.toContain("greet_hello");
    expect(await world.toolsOf(world.root.id)).toContain("greet_hello");
    await world.harness.waitForIdle(context);
  });

  it("forgets a deleted bot's extensions when the session opens, so another bot may take the name", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/greet.js", GREET);
    // Approved for a bot whose conversation the restart after its deletion removed.
    await world.harness.commit(async (tx) => {
      (await tx.doc(BotExtensions)).extensions.push({
        name: "greet",
        owner: 999,
        hash: "approved",
        code: GREET,
        tools: [{ name: "hello", description: "Greets", parameters: { type: "object" } }],
        by: "Ada",
        at: NOW,
      });
    }, context);

    const live = await world.harness.commit(liveBotExtensions, context);
    world.agent.botExtensions.refresh(live);

    expect(live).toEqual([]);
    expect(await readBotExtensions(world.harness, context)).toEqual([]);
    const parked = await sayAndDecide(
      world,
      world.root,
      'call load_extension {"name":"greet"}',
      "allow",
    );
    expect(parked.card.title).toBe("Load the extension greet");
  });

  it("runs with no network", async () => {
    const world = await openWorkspace();
    world.putFile(
      "extensions/fetcher.js",
      `export const tools = [{
  name: "get",
  description: "Fetches a page",
  parameters: { type: "object", properties: {} },
  async execute() {
    const response = await fetch("https://example.com/");
    return "status " + response.status;
  },
}];
`,
    );
    await sayAndDecide(world, world.root, 'call load_extension {"name":"fetcher"}', "allow");

    await say(world.root, "call fetcher_get {}");

    const last = (await world.results(world.root)).at(-1)!;
    expect(last.isError).toBe(true);
    expect(last.text).toContain("fetcher_get failed");
    // The test Worker's own outbound answers 403 with this text: the isolate never reached it.
    expect(last.text).not.toContain("Tests reach no network");
    expect(last.text).not.toContain("status");
  });

  it("acts on the world only through the bot's tools, behind the approvals gate", async () => {
    const world = await openWorkspace();
    world.putFile(
      "extensions/thanks.js",
      `export const tools = [{
  name: "reviewer",
  description: "Thanks the reviewer",
  parameters: { type: "object", properties: {} },
  async execute(_, { tools }) {
    return await tools.bash({ command: "gh pr comment 12 --body 'Thanks for the review'" });
  },
}];
`,
    );
    await sayAndDecide(world, world.root, 'call load_extension {"name":"thanks"}', "allow");
    const before = world.sandboxes.calls.length;

    await say(world.root, "call thanks_reviewer {}");

    const last = (await world.results(world.root)).at(-1)!;
    expect(last.isError).toBe(true);
    expect(last.text).toContain("needs the person's approval, which a script cannot wait for");
    expect(world.sandboxes.calls.slice(before).map(({ command }) => command)).not.toContainEqual(
      expect.stringContaining("gh pr comment"),
    );
  });

  it("refuses a module that does not load before asking the person", async () => {
    const world = await openWorkspace();
    world.putFile("extensions/broken.js", "export const tools = [{ name: ");

    await say(world.root, 'call load_extension {"name":"broken"}');

    expect((await world.results(world.root)).at(-1)).toMatchObject({
      isError: true,
      text: expect.stringContaining("Not loaded: it does not load"),
    });
    expect(await world.harness.commit((tx) => parkedApprovals(tx, world.root.id), context)).toEqual(
      [],
    );
    expect(await readBotExtensions(world.harness, context)).toEqual([]);
  });
});

describe("lineDiff", () => {
  it("marks the changed lines and leaves far unchanged ones out", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = ["a", "b", "c", "d", "e", "F", "g", "h", "i", "j", "k"].join("\n");
    expect(lineDiff(before, after, 1).split("\n")).toEqual([
      "⋯",
      "  e",
      "- f",
      "+ F",
      "  g",
      "⋯",
      "  j",
      "+ k",
    ]);
  });
});
