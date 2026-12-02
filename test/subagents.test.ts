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
import { runInDurableObject } from "cloudflare:test";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  type Conversation,
  Harness,
  type HarnessSettings,
  MemoryStorage,
  type Storage,
  defineDoc,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { refreshStoredAgents } from "../src/session/agent-configuration.ts";
import { PROGRESS_THROTTLE_MS, Subagents } from "../src/subagents.ts";
import { crashable, endsTask } from "./crash.ts";
import { ActivityTagger, harnessActivityReader } from "../src/activity.ts";
import { TASK_KIND } from "../src/protocol.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import type { SandboxExecResult } from "../src/sandbox/port.ts";
import { uniqueName } from "./names.ts";
import { env } from "./worker-bindings.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };
/** A retry a restart needs costs no wall clock: the backoff sleeps on the harness clock, which a test must move. */
const NO_BACKOFF: HarnessSettings = { retry: { baseDelayMs: 0 } };

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);

const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** The request's newest message that is not a prompt change: what the model is answering. */
const latest = (messages: readonly Message[]): Message =>
  messages.findLast((message) => (message.role as string) !== "system")!;

/** One scripted model for the main agent and its subagents: `route` answers by the newest message. */
async function open(
  route: (
    last: { role: string; text: string },
    messages: readonly Message[],
  ) => ReturnType<typeof say>,
  options: {
    maxSubagents?: number;
    storage?: Storage;
    sandboxes?: MemorySandboxes;
    codemodeSandbox?: CodemodeSandboxBase;
    /** The harness clock; the wall clock when absent. */
    now?: () => number;
    existing?: boolean;
    /** Harness policies a test sets, such as a retry with no backoff. */
    settings?: HarnessSettings;
  } = {},
) {
  const faux = fauxProvider();
  const step: FauxResponseStep = (request) => {
    const last = latest(request.messages);
    return route({ role: last.role, text: textOf(last) }, request.messages);
  };
  faux.setResponses(Array.from({ length: 80 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = options.sandboxes ?? new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
    codemodeSandbox: options.codemodeSandbox,
    ...(options.maxSubagents === undefined ? {} : { maxSubagents: options.maxSubagents }),
  });
  const harness = await Harness.open(
    options.storage ?? new MemoryStorage(),
    {
      ...agent.options,
      models,
      ...(options.now === undefined ? {} : { now: options.now }),
      // A test that sets one policy keeps the harness's own prompt sections.
      ...(options.settings === undefined
        ? {}
        : {
            settings: {
              ...(typeof agent.options.settings === "function"
                ? undefined
                : agent.options.settings),
              ...options.settings,
            },
          }),
    },
    context,
  );
  // A reopened storage already holds the main conversation: the one its subagents were spawned in. A live Session's
  // own conversation sits beside it and holds none, so the record says which one the main is.
  const main =
    options.existing === true
      ? await reopenedMain(harness)
      : await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  return { harness, main, sandboxes, agent };
}

/** The conversation a reopened storage's subagents were spawned in; its first conversation when it has none. */
async function reopenedMain(harness: Harness): Promise<Conversation> {
  const page = await harness.commit((tx) => tx.scanConversations({}, 10), context);
  for (const { id } of page.items) {
    if ((await harness.snapshot(Subagents, id, context)) !== undefined)
      return (await harness.conversation(id, context))!;
  }
  return (await harness.conversation(page.items[0]!.id, context))!;
}

async function ask(conversation: Conversation, content: string): Promise<void> {
  const settled = await (
    await conversation.submit({ type: "input", content }, context)
  ).wait(context);
  expect(settled.status).toBe("done");
}

const agents = async (harness: Harness, main: Conversation) =>
  (await harness.snapshot(Subagents, main.id, context))?.agents ?? {};

/** Text of every message the main agent's model can see, oldest first. */
async function mainTranscript(harness: Harness, main: Conversation): Promise<string[]> {
  const page = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: main.id }, 200),
    context,
  );
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .map((message) => `${message.role}: ${textOf(message)}`);
}

/** Waits for everything the harness can run, then checks that these subagents ended. */
const settle = async (harness: Harness, main: Conversation, ids: readonly string[]) => {
  await drain(harness);
  const records = await agents(harness, main);
  expect(
    ids.filter((id) => ["queued", "running"].includes(records[id]?.state ?? "queued")),
  ).toEqual([]);
};

describe("background subagents", () => {
  it("runs a subagent in its own sandbox and wakes the main agent with only its result", async () => {
    const { harness, main, sandboxes } = await open(({ role, text }) => {
      if (text.includes("Write the report")) {
        return call("subagent_spawn", { task: "Create report.md saying hello", label: "writer" });
      }
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Started the writer.");
      if (text.includes("Create report.md")) {
        return call("write", { path: "report.md", content: "hello\n" });
      }
      if (role === "toolResult") return say("Wrote report.md with the greeting.");
      if (text.startsWith("[subagent sa1 · writer] done")) return say("The writer finished.");
      return say("?");
    });
    try {
      await ask(main, "Write the report in the background");
      // The main agent answered before the subagent finished: it did not wait for it.
      expect((await mainTranscript(harness, main)).at(-1)).toBe("assistant: Started the writer.");

      await settle(harness, main, ["sa1"]);

      const record = (await agents(harness, main)).sa1!;
      expect(record).toMatchObject({ state: "done", result: "Wrote report.md with the greeting." });
      const transcript = await mainTranscript(harness, main);
      expect(transcript.slice(-2)).toEqual([
        "user: [subagent sa1 · writer] done:\nWrote report.md with the greeting.\nFull log: subagent_result id=sa1 log=true",
        "assistant: The writer finished.",
      ]);
      // The subagent's task prompt and tool calls stay out of the main agent's context.
      expect(transcript.join("\n")).not.toContain("hello");
      // It worked in its own sandbox, which is released once it is done.
      expect(sandboxes.destroyed).toEqual([record.sandboxId]);
    } finally {
      await harness.close(context);
    }
  });

  it("writes the subagent's file into the sandbox assigned to its conversation", async () => {
    const sandboxes = new MemorySandboxes();
    const written: string[] = [];
    const original = sandboxes.provider;
    const { harness, main } = await open(
      ({ role, text }) => {
        if (text.includes("go")) return call("subagent_spawn", { task: "Create a.txt" });
        if (role === "toolResult" && text.startsWith("Spawned")) return say("ok");
        // Only the subagent writes: the main agent, on a computer of its own, reads the task in the subagent's report.
        if (role === "user" && text.includes("Create a.txt") && !text.startsWith("[subagent"))
          return call("write", { path: "src/a.txt", content: "A" });
        if (role === "toolResult") {
          written.push(...[...sandboxes.files.values()].flatMap((files) => [...files.keys()]));
          return say("done");
        }
        return say("noted");
      },
      { sandboxes },
    );
    expect(sandboxes.provider).toBe(original);
    try {
      await ask(main, "go");
      await settle(harness, main, ["sa1"]);
      expect(written).toEqual(["/home/user/src/a.txt"]);
    } finally {
      await harness.close(context);
    }
  });

  it("blocks a denied command before it reaches the sandbox", async () => {
    const results: string[] = [];
    const { harness, main, sandboxes } = await open(({ role, text }) => {
      if (text.includes("go"))
        return call("subagent_spawn", { task: "Publish the branch", label: "pusher" });
      if (role === "toolResult" && text.startsWith("Spawned")) return say("ok");
      if (text.startsWith("[subagent")) return say("noted");
      if (text.includes("Publish the branch"))
        return call("bash", { command: "git push --force origin main" });
      if (role === "toolResult") {
        results.push(text);
        return say("I could not push.");
      }
      return say("noted");
    });
    try {
      await ask(main, "go");
      await settle(harness, main, ["sa1"]);
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("Tool call blocked: superagent guard: force or delete push");
      expect(sandboxes.calls).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("offers a worker Code Mode and its direct reporting tool, while nested calls keep the shell guard", async () => {
    const codemodeSandbox = createInlineCodemodeSandbox();
    const results: string[] = [];
    const { harness, main, sandboxes } = await open(
      ({ role, text }) => {
        if (text === "Start the probe") return call("subagent_spawn", { task: "Run the probe" });
        if (text === "Run the probe")
          return call("codemode", {
            code: `
        const names = ALL_TOOLS.map(tool => tool.name).sort();
        await tools.write({ path: "probe.txt", content: "probe" });
        const { text: content } = await tools.read({ path: "probe.txt" });
        const blocked = await tools.bash({ command: "git push --force origin main" })
          .then(() => "EXECUTED", error => error.message);
        return { names, content, blocked };
      `,
          });
        if (text.startsWith("Script completed")) {
          results.push(text);
          return call("report_to_parent", {
            status: "progress",
            summary: "Probe results received",
          });
        }
        if (role === "toolResult" && text.startsWith("Reported to main"))
          return say("Probe complete");
        return say("Noted");
      },
      { codemodeSandbox },
    );
    try {
      await ask(main, "Start the probe");
      await settle(harness, main, ["sa1"]);
      const worker = (await agents(harness, main)).sa1!;
      const child = await harness.conversation(worker.conversationId, context);
      expect((await child?.agent(context))?.tools.map(({ name }) => name).sort()).toEqual([
        "codemode",
        "report_to_parent",
      ]);
      // The main agent runs Code Mode on the workspace's computer, apart from the worker's sandbox (ADR 0001).
      expect((await main.agent(context)).tools.map(({ name }) => name)).toContain("codemode");
      expect(results).toHaveLength(1);
      expect(results[0]).toContain('"names":["bash","edit","read","write"]');
      expect(results[0]).toContain('"content":"probe"');
      expect(results[0]).toContain("superagent guard: force or delete push");
      expect(sandboxes.calls).toEqual([]);
      expect(worker.reports.map(({ summary }) => summary)).toContain("Probe results received");
    } finally {
      await harness.close(context);
      await codemodeSandbox.close();
    }
  });

  it("keeps read continuation notices separate from file text and returns images as image blocks", async () => {
    const codemodeSandbox = createInlineCodemodeSandbox();
    const sandboxes = new MemorySandboxes();
    const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    sandboxes.run = ({ sandboxId }) => {
      const pixel = Uint8Array.from(atob(gif), (character) => character.charCodeAt(0));
      sandboxes.files.get(sandboxId)?.set("/home/user/pixel.gif", pixel);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    let result = "";
    const { harness, main } = await open(
      ({ text }) => {
        if (text === "Start read probe")
          return call("subagent_spawn", { task: "Read a large file" });
        if (text === "Read a large file")
          return call("codemode", {
            code: String.raw`
        await tools.write({ path: "large.txt", content: "line\n".repeat(2000) + "tail" });
        await tools.bash({ command: "prepare image fixture" });
        const page = await tools.read({ path: "large.txt" });
        const tail = await tools.read({ path: "large.txt", offset: 2001 });
        const limited = await tools.read({ path: "large.txt", limit: 1 });
        const pixel = await tools.read({ path: "pixel.gif" });
        return {
          continuation: page.diagnostics ?? [],
          lastLine: page.text?.trimEnd().split("\n").at(-1),
          tail,
          limited,
          pixel: { type: pixel.type, mimeType: pixel.mimeType, data: pixel.data },
        };
      `,
          });
        if (text.startsWith("Script completed")) result = text;
        return say("Noted");
      },
      { codemodeSandbox, sandboxes },
    );
    try {
      await ask(main, "Start read probe");
      await settle(harness, main, ["sa1"]);
      const output = result.slice(result.indexOf("{", result.indexOf("Output:")));
      expect(JSON.parse(output)).toEqual({
        continuation: [expect.stringContaining("offset=2001")],
        lastLine: "line",
        tail: { type: "text", text: "tail", diagnostics: [] },
        limited: { type: "text", text: "line", diagnostics: [expect.stringContaining("offset=2")] },
        pixel: { type: "image", mimeType: "image/gif", data: gif },
      });
    } finally {
      await harness.close(context);
      await codemodeSandbox.close();
    }
  });

  it("upgrades an existing idle worker without removing its tools on rollback", async () => {
    await runInDurableObject(
      env.SESSIONS.getByName(uniqueName("codemode-migration")),
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        const storage = () => openDurableObjectSqliteStorage(state.storage);
        const route = ({ text }: { text: string }) =>
          text === "Spawn a worker"
            ? call("subagent_spawn", { task: "Finish immediately" })
            : say("Done");
        const original = await open(route, { storage: await storage() });
        let workerId;
        try {
          await ask(original.main, "Spawn a worker");
          await settle(original.harness, original.main, ["sa1"]);
          workerId = (await agents(original.harness, original.main)).sa1!.conversationId;
        } finally {
          await original.harness.close(context);
        }

        const toolNames = async (harness: Harness) => {
          const child = await harness.conversation(workerId, context);
          return (await child?.agent(context))?.tools.map(({ name }) => name).sort();
        };
        const codemodeSandbox = createInlineCodemodeSandbox();
        const upgraded = await open(route, {
          storage: await storage(),
          codemodeSandbox,
          existing: true,
        });
        try {
          for (let pass = 0; pass < 2; pass++) {
            await refreshStoredAgents(upgraded.harness, upgraded.agent, []);
            expect(await toolNames(upgraded.harness)).toEqual(["codemode", "report_to_parent"]);
          }
        } finally {
          await upgraded.harness.close(context);
          await codemodeSandbox.close();
        }

        const rolledBack = await open(route, { storage: await storage(), existing: true });
        try {
          expect(await toolNames(rolledBack.harness)).toEqual([
            "bash",
            "edit",
            "read",
            "report_to_parent",
            "write",
          ]);
        } finally {
          await rolledBack.harness.close(context);
        }
      },
    );
  });

  it("delivers a blocked report as a question that wakes the main agent, and steers the subagent with the answer", async () => {
    const { harness, main } = await open(({ role, text }) => {
      if (text.includes("Pick a database"))
        return call("subagent_spawn", { task: "Choose the database", label: "db" });
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Asked db.");
      if (text.includes("Choose the database")) {
        return call("report_to_parent", {
          status: "blocked",
          summary: "Two options fit.",
          question: "Postgres or SQLite?",
        });
      }
      if (role === "toolResult" && text === "Reported to main agent.")
        return say("Waiting for the decision.");
      if (text.startsWith("[subagent sa1 · db] blocked"))
        return say("db needs a decision: Postgres or SQLite?");
      if (text.startsWith("[subagent sa1 · db] done")) return say("db is waiting.");
      return say("noted");
    });
    try {
      await ask(main, "Pick a database");
      await settle(harness, main, ["sa1"]);

      const transcript = await mainTranscript(harness, main);
      expect(transcript).toContain(
        "user: [subagent sa1 · db] blocked: Two options fit.\nQuestion for you: Postgres or SQLite?",
      );
      expect(transcript).toContain("assistant: db needs a decision: Postgres or SQLite?");
      expect((await agents(harness, main)).sa1!.reports).toMatchObject([
        { status: "blocked", summary: "Two options fit.", question: "Postgres or SQLite?" },
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("adds a progress report to the main agent's context without starting a turn, and holds a second one inside the throttle window", async () => {
    let reports = 0;
    const { harness, main } = await open(({ role, text }) => {
      if (text.includes("Index the repo"))
        return call("subagent_spawn", { task: "Index everything", label: "indexer" });
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Indexing.");
      if (text.includes("Index everything") || (role === "toolResult" && reports < 2)) {
        reports++;
        return call("report_to_parent", { status: "progress", summary: `step ${reports}` });
      }
      if (role === "toolResult") return say("Indexed.");
      if (text.startsWith("[subagent sa1 · indexer] done")) return say("Index ready.");
      return say("unexpected turn");
    });
    try {
      await ask(main, "Index the repo");
      await settle(harness, main, ["sa1"]);

      const transcript = await mainTranscript(harness, main);
      // The first progress report is in context; no turn answered it, and the second was held.
      expect(transcript).toContain("user: [subagent sa1 · indexer] progress: step 1");
      expect(transcript.join("\n")).not.toContain("progress: step 2");
      expect(transcript.join("\n")).not.toContain("unexpected turn");
      expect((await agents(harness, main)).sa1!.reports.map((report) => report.summary)).toEqual([
        "step 1",
        "step 2",
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("queues subagents past the concurrency cap and starts the next when one finishes", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const sandboxes = new MemorySandboxes();
    // The first subagent's command holds its slot until released.
    sandboxes.run = async () => {
      started.resolve();
      await release.promise;
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };
    const { harness, main } = await open(
      ({ role, text }) => {
        if (text.includes("Review both")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("subagent_spawn", { task: "Check file one", label: "first" }),
              fauxToolCall("subagent_spawn", { task: "Check file two", label: "second" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (role === "toolResult" && text.startsWith("Spawned")) return say("Both dispatched.");
        if (text.startsWith("[subagent")) return say("noted");
        if (text.includes("Check file one")) return call("bash", { command: "npm test" });
        if (role === "toolResult") return say("First reviewed.");
        if (text.includes("Check file two")) return say("Second reviewed.");
        return say("noted");
      },
      { maxSubagents: 1, sandboxes },
    );
    const states = async () =>
      Object.values(await agents(harness, main)).map((record) => record.state);
    try {
      await ask(main, "Review both files");
      await started.promise;
      expect(await states()).toEqual(["running", "queued"]);

      release.resolve();
      await settle(harness, main, ["sa1", "sa2"]);
      expect(await states()).toEqual(["done", "done"]);
      expect(Object.values(await agents(harness, main))).toMatchObject([
        { state: "done", result: "First reviewed." },
        { state: "done", result: "Second reviewed." },
      ]);
    } finally {
      release.resolve();
      await harness.close(context);
    }
  });

  it("tags the task that runs a subagent with the subagent's conversation, though the engine files it under the main one", async () => {
    const started = Promise.withResolvers<void>();
    const sandboxes = new MemorySandboxes();
    sandboxes.run = () => {
      started.resolve();
      return new Promise(() => {});
    };
    const { harness, main } = await open(
      ({ role, text }) => {
        if (text.includes("Start a long job"))
          return call("subagent_spawn", { task: "Run the long job", label: "job" });
        if (text.includes("Cancel it")) return call("subagent_stop", { id: "sa1" });
        if (role === "toolResult") return say("Done.");
        if (text.includes("Run the long job")) return call("bash", { command: "sleep 600" });
        return say("?");
      },
      { sandboxes },
    );
    try {
      await ask(main, "Start a long job");
      await started.promise;
      const watch = await harness.watchTaskGraph(context);
      const graph = watch.value;
      await watch.stop();
      const tagged = await new ActivityTagger(harnessActivityReader(harness), context).tag(graph);
      const run = Object.values(tagged.tasks).find(({ kind }) => kind === TASK_KIND.subagentRun)!;
      expect(run.conversationId).toBe(main.id);
      expect(run.subject).toBe((await agents(harness, main)).sa1!.conversationId);
      expect(run.label).toBe("job");
      await ask(main, "Cancel it");
      await drain(harness);
    } finally {
      await harness.close(context);
    }
  });

  it("stops a running subagent without reporting a result", async () => {
    const started = Promise.withResolvers<void>();
    const sandboxes = new MemorySandboxes();
    sandboxes.run = () => {
      started.resolve();
      return new Promise(() => {});
    };
    const { harness, main } = await open(
      ({ role, text }) => {
        if (text.includes("Start a long job"))
          return call("subagent_spawn", { task: "Run the long job", label: "job" });
        if (text.includes("Cancel it")) return call("subagent_stop", { id: "sa1" });
        if (role === "toolResult" && text.startsWith("Spawned")) return say("Started.");
        if (role === "toolResult" && text.startsWith("Stopped")) return say("Cancelled.");
        if (text.includes("Run the long job")) return call("bash", { command: "sleep 600" });
        return say("unexpected turn");
      },
      { sandboxes },
    );
    try {
      await ask(main, "Start a long job");
      await started.promise;
      await ask(main, "Cancel it");
      await drain(harness);
      expect(sandboxes.destroyed).toHaveLength(1);

      expect((await agents(harness, main)).sa1!.state).toBe("stopped");
      const transcript = (await mainTranscript(harness, main)).join("\n");
      expect(transcript).not.toContain("[subagent sa1");
      expect(transcript).not.toContain("unexpected turn");
    } finally {
      await harness.close(context);
    }
  });

  it("reads a subagent's result and its transcript tail on demand", async () => {
    const outputs: string[] = [];
    const { harness, main } = await open(({ role, text }) => {
      if (text.includes("in the background"))
        return call("subagent_spawn", { task: "Summarize the changelog", label: "sum" });
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Started.");
      if (text === "Summarize the changelog") return call("bash", { command: "cat CHANGELOG.md" });
      if (text.startsWith("[subagent sa1 · sum] done")) return say("Summary is in.");
      if (text.includes("Show the result")) return call("subagent_result", { id: "sa1" });
      if (text.includes("Show the log")) return call("subagent_result", { id: "sa1", log: true });
      if (role === "toolResult" && text.startsWith("ok")) return say("Three releases this month.");
      if (role === "toolResult") {
        outputs.push(text);
        return say("Shown.");
      }
      return say("noted");
    });
    try {
      await ask(main, "Summarize the changelog in the background");
      await settle(harness, main, ["sa1"]);
      await ask(main, "Show the result");
      await ask(main, "Show the log");

      expect(outputs).toEqual([
        "Three releases this month.",
        '[tool] bash {"command":"cat CHANGELOG.md"}\n[assistant] Three releases this month.',
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("delivers the newest held progress report once the throttle window passes", async () => {
    const release = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<void>();
    const sandboxes = new MemorySandboxes();
    sandboxes.run = async () => {
      holding.resolve();
      await release.promise;
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };
    let reports = 0;
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const { harness, main } = await open(
      ({ role, text }) => {
        if (text.includes("Index the repo"))
          return call("subagent_spawn", { task: "Index everything", label: "indexer" });
        if (role === "toolResult" && text.startsWith("Spawned")) return say("Indexing.");
        if (text.startsWith("[subagent")) return say("Index ready.");
        if (text === "Index everything" || (role === "toolResult" && reports < 3)) {
          reports++;
          return call("report_to_parent", { status: "progress", summary: `step ${reports}` });
        }
        if (role === "toolResult" && text === "Reported to main agent.")
          return call("bash", { command: "npm run index" });
        return say("Indexed.");
      },
      { sandboxes, now: () => clock },
    );
    try {
      await ask(main, "Index the repo");
      await holding.promise;
      // Steps 2 and 3 arrived inside the window, so a flush sleeps until it ends. Move the clock there and wake
      // the sleep as the host's alarm would.
      clock += PROGRESS_THROTTLE_MS;
      harness.resume();
      const newest = "[subagent sa1 · indexer] progress: step 3";
      await expect
        .poll(async () => (await mainTranscript(harness, main)).join("\n"))
        .toContain(newest);

      const transcript = (await mainTranscript(harness, main)).join("\n");
      expect(transcript).toContain("[subagent sa1 · indexer] progress: step 1");
      // Step 2 was superseded by step 3 while held.
      expect(transcript).not.toContain("progress: step 2");
      release.resolve();
      await settle(harness, main, ["sa1"]);
      expect(
        (await mainTranscript(harness, main)).filter((line) => line.includes(newest)),
      ).toHaveLength(1);
    } finally {
      release.resolve();
      await harness.close(context);
    }
  });

  it("reads records stored before a result, an error and the flush had their own state", async () => {
    // Version 1 of the document, as an earlier deploy wrote it.
    const SubagentsV1 = defineDoc<{ count: number; agents: JsonObject }>({
      kind: "app.subagents",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "initial",
      initial: () => ({ count: 0, agents: {} }),
      checkpointWhen: () => false,
    });
    const record = (id: string, fields: JsonObject): JsonObject => ({
      id,
      label: id,
      task: "Index",
      conversationId: 9,
      sandboxId: `box-${id}`,
      reports: [],
      spawnedBy: 1,
      lastProgressAt: 0,
      ...fields,
    });
    const held = { status: "progress", summary: "step 2", at: 5, byTask: 7 };
    const { harness, main } = await open(() => say("Noted."));
    try {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(SubagentsV1, main.id);
        doc.count = 4;
        doc.agents = {
          sa1: record("sa1", { state: "done", result: "Indexed." }),
          sa2: record("sa2", { state: "failed" }),
          sa3: record("sa3", { state: "running", heldProgress: held, flushing: true }),
          sa4: record("sa4", { state: "stopped", error: "left over", heldProgress: held }),
        };
      }, context);

      expect(await agents(harness, main)).toEqual({
        sa1: record("sa1", { state: "done", result: "Indexed." }),
        sa2: record("sa2", { state: "failed", error: "unknown error" }),
        sa3: record("sa3", { state: "running", flush: { held } }),
        // A held report with no flush waiting would never have been delivered, and a stopped one keeps no error.
        sa4: record("sa4", { state: "stopped" }),
      });
    } finally {
      await harness.close(context);
    }
  });

  it.each(["direct tool", "codemode"])(
    "resumes a subagent with a %s call in flight and reports once",
    async (mode) => {
      const sandboxes = new MemorySandboxes();
      const holding = Promise.withResolvers<void>();
      // The sandbox outlives the process: the command runs on, and finishes after the restart.
      const finishing = Promise.withResolvers<SandboxExecResult>();
      sandboxes.run = ({ command }) => {
        if (command === "printf start") return { exitCode: 0, stdout: "start", stderr: "" };
        holding.resolve();
        return finishing.promise;
      };
      const openSandbox = () => (mode === "codemode" ? createInlineCodemodeSandbox() : undefined);
      const route = ({ role, text }: { role: string; text: string }) => {
        if (text.includes("Fix the test"))
          return call("subagent_spawn", { task: "Repair the flaky test", label: "fixer" });
        if (role === "toolResult" && text.startsWith("Spawned")) return say("Dispatched.");
        if (text.startsWith("[subagent")) return say("The fixer is done.");
        if (text === "Repair the flaky test") {
          if (mode === "direct tool") return call("bash", { command: "npm test" });
          return call("codemode", {
            code: `
          const before = await tools.bash({ command: "printf start" });
          const after = await tools.bash({ command: "npm test" });
          return before.output.trim() + ": " + after.output.trim();
        `,
          });
        }
        // After the restart the call waits for the same command and gets its output.
        if (role === "toolResult") return say(`Repaired: ${text.trim().split("\n").at(-1)}`);
        return say("noted");
      };
      // A Durable Object's SQLite outlives the harness that wrote it, as it outlives an evicted instance.
      await runInDurableObject(
        env.SESSIONS.getByName(uniqueName("subagent-restart")),
        async (_instance, state) => {
          // Let the Session finish opening its own harness before writing beside it.
          await state.blockConcurrencyWhile(async () => {});
          const firstSandbox = openSandbox();
          const first = await open(route, {
            storage: await openDurableObjectSqliteStorage(state.storage),
            sandboxes,
            codemodeSandbox: firstSandbox,
          });
          await ask(first.main, "Fix the test in the background");
          await holding.promise;
          // The process dies while the subagent's command runs.
          await first.harness.close(context);
          await firstSandbox?.close();

          finishing.resolve({ exitCode: 0, stdout: "all tests passed\n", stderr: "" });
          const secondSandbox = openSandbox();
          const second = await open(route, {
            storage: await openDurableObjectSqliteStorage(state.storage),
            sandboxes,
            existing: true,
            codemodeSandbox: secondSandbox,
          });
          try {
            second.harness.resume();
            await settle(second.harness, second.main, ["sa1"]);

            expect((await agents(second.harness, second.main)).sa1).toMatchObject({
              state: "done",
              result:
                mode === "codemode"
                  ? "Repaired: start: all tests passed"
                  : "Repaired: all tests passed",
            });
            // Started once: the call run again found the running command instead of starting another.
            expect(sandboxes.starts.map(({ command }) => command)).toEqual(
              mode === "codemode" ? ["printf start", "npm test"] : ["npm test"],
            );
            const reports = (await mainTranscript(second.harness, second.main)).filter((line) =>
              line.startsWith("user: [subagent sa1 · fixer] done"),
            );
            expect(reports).toHaveLength(1);
            expect(Object.keys(await agents(second.harness, second.main))).toEqual(["sa1"]);
          } finally {
            await second.harness.close(context);
            await secondSandbox?.close();
          }
        },
      );
    },
  );

  it("reports a subagent's result once when the evicted host left the report sent but unrecorded", async () => {
    const storage = new MemoryStorage();
    const sandboxes = new MemorySandboxes();
    // The host dies at the commit that would have ended the subagent's run, after the report was submitted to the main
    // agent: the report is durable and the run's record of having sent it is not.
    const crash = crashable(storage, [(writes) => endsTask(writes, TASK_KIND.subagentRun)]);
    const route = ({ role, text }: { role: string; text: string }) => {
      if (text.includes("Write the report")) {
        return call("subagent_spawn", {
          task: "Create report.md saying hello",
          label: "writer",
        });
      }
      if (role === "toolResult" && text.startsWith("Spawned")) return say("Started the writer.");
      if (text.includes("Create report.md saying hello")) {
        return call("write", { path: "report.md", content: "hello\n" });
      }
      if (role === "toolResult") return say("Wrote report.md with the greeting.");
      if (text.startsWith("[subagent sa1 · writer] done")) return say("The writer finished.");
      return say("?");
    };
    const first = await open(route, { storage: crash.storage, sandboxes, settings: NO_BACKOFF });
    await ask(first.main, "Write the report in the background");
    await crash.died();
    await first.harness.closed;

    crash.revive();
    const second = await open(route, {
      storage: crash.storage,
      sandboxes,
      existing: true,
      settings: NO_BACKOFF,
    });
    second.harness.resume();
    await settle(second.harness, second.main, ["sa1"]);

    // The run resumes at its report: the submission its request id already made is found, so the main agent reads the
    // result once, and the subagent records it once.
    expect((await agents(second.harness, second.main)).sa1).toMatchObject({
      state: "done",
      result: "Wrote report.md with the greeting.",
    });
    const reports = (await mainTranscript(second.harness, second.main)).filter((line) =>
      line.startsWith("user: [subagent sa1 · writer] done"),
    );
    expect(reports).toHaveLength(1);
    await second.harness.close(context);
  });
});
