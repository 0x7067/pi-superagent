import { triggerPath } from "../src/trigger-path.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import {
  type ConversationId,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  MemoryStorage,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import durableManifest from "@earendil-works/pi-durable/package.json?raw";
import ownManifest from "../package.json?raw";
import { ApprovalRules, createApprovals } from "../src/approvals.ts";
import { connectorOutward } from "../src/connectors.ts";
import {
  DeliverScheduledInstruction,
  type ScheduledInstruction,
  ScheduleDeliveries,
} from "../src/schedule.ts";
import { nothingToReportTool, scheduleTool } from "../src/tools.ts";
import {
  createTrigger,
  createTriggerExtension,
  deliverWebhook,
  formatWorkflowInput,
  MAX_OPEN_BATCHES_BYTES,
  SendTriggerBatch,
  TriggerBatches,
  Triggers,
} from "../src/triggers.ts";
import { createWorkflows, outcomeOf, workflowPath } from "../src/workflows.ts";
import { TASK_KIND } from "../src/protocol.ts";
import { SandboxExecutionEnv } from "../src/sandbox/env.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const NOW = Date.parse("2026-11-22T10:00:00.000Z");
const open = () => undefined;
/** A 1x1 PNG, which the image checks pass. */
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/**
 * Resolves once `check` holds, for what a test cannot drain while a call is held: it looks again after each stored
 * commit and each call to `http_request`, and runs what is due before each look, as the host's alarm would.
 */
async function eventually(
  bot: { readonly harness: Harness; called(): Promise<void> },
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  for (;;) {
    let observation: { detach(): void } | undefined;
    const next = new Promise<void>((resolve) => {
      observation = bot.harness.observeCommits({ advance: () => resolve(), end: () => resolve() });
    });
    const called = bot.called();
    bot.harness.resume();
    const held = await check();
    if (!held) await Promise.race([next, called]);
    observation?.detach();
    if (held) return;
  }
}

/**
 * A bot on a computer whose files the test writes, with code mode's sandbox, the routine and trigger tasks, the skill
 * workflows and the approvals gate after them, as the main agent selects them. Its read tool `http_request` and its
 * write tool `write` record every call that reaches them.
 */
async function openBot() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const sandbox = createInlineCodemodeSandbox();
  const files: Record<string, string> = {};
  // What code mode saves, an image a script showed, lands on the computer, as the workspace's computer takes it.
  const sandboxes = new MemorySandboxes();
  const computer = new SandboxExecutionEnv(sandboxes.provider("bot"));
  const env = {
    readTextFile: async (path: string) =>
      path in files
        ? { ok: true, value: files[path] }
        : { ok: false, error: { code: "not_found", message: `${path}: no such file` } },
    createTempDir: computer.createTempDir.bind(computer),
    writeFile: computer.writeFile.bind(computer),
  } as unknown as ExecutionEnv;
  const reached: string[] = [];
  // While held, a call to `http_request` waits until the test lets it go. Each call tells whoever waits for one.
  let held: Promise<void> | undefined;
  let onCall: (() => void)[] = [];
  const called = () =>
    new Promise<void>((resolve) => {
      onCall.push(resolve);
    });
  const hold = (): (() => void) => {
    let release!: () => void;
    held = new Promise((resolve) => {
      release = resolve;
    });
    return () => {
      held = undefined;
      release();
    };
  };
  const httpTool = defineTool({
    name: "http_request",
    description: "Sends an HTTP request.",
    parameters: obj({ method: str(), url: str(), body: opt(str()) }),
    callers: ["model", "tools"],
    execute: async (args) => {
      reached.push(`http_request ${args.method} ${args.url}`);
      const waiting = onCall;
      onCall = [];
      for (const resolve of waiting) resolve();
      await held;
      return { output: [{ type: "text", text: "200 OK: 2 new issues" }] };
    },
  });
  const writeTool = defineTool({
    name: "write",
    description: "Writes a file.",
    parameters: obj({ path: str(), content: str() }),
    callers: ["model", "tools"],
    execute: async (args) => {
      reached.push(`write ${args.path}`);
      return { output: [{ type: "text", text: "written" }] };
    },
  });
  const workflows = createWorkflows({ sandbox, outward: connectorOutward });
  const approvals = createApprovals({ person: async () => undefined, outward: connectorOutward });
  const triggers = createTriggerExtension({
    url: (id) => `https://agent.example${triggerPath(id)}`,
  });
  // The session's work gate, as src/chat.ts wires it: until when the workspace may not spend, or undefined.
  let paused: { until: number } | undefined;
  const pause = (until: number | undefined) => {
    paused = until === undefined ? undefined : { until };
  };
  const base = defineExtension({
    name: "bot",
    tasks: [DeliverScheduledInstruction],
    tools: [scheduleTool, nothingToReportTool, httpTool, writeTool],
    hooks: [
      hook(DeliverScheduledInstruction, { due: () => paused }),
      hook(SendTriggerBatch, { due: () => paused }),
    ],
  });
  const registry = createRegistry();
  registry.install(base);
  registry.install(triggers.extension);
  registry.install(workflows.extension);
  registry.install(approvals.extension);
  let clock = NOW;
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, now: () => clock, env: () => env },
    context,
  );
  const root = await harness.root(context);
  await root.configure(
    {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [base, triggers.extension, workflows.extension, approvals.extension],
      tools: [
        scheduleTool,
        nothingToReportTool,
        httpTool,
        writeTool,
        workflows.tool,
        ...triggers.tools,
        approvals.tool,
        approvals.ask,
      ],
    },
    context,
  );

  /** The bot's inputs, oldest first. */
  const inputs = async (): Promise<string[]> =>
    (await root.context(context)).messages.flatMap((message: Message) =>
      message.role !== "user"
        ? []
        : [
            typeof message.content === "string"
              ? message.content
              : message.content
                  .flatMap((part) => (part.type === "text" ? [part.text] : []))
                  .join(""),
          ],
    );
  /** A routine due now, delivered as its alarm would. */
  const deliver = async (scheduled: Omit<ScheduledInstruction, "conversationId" | "runAt">) => {
    const id = await root.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          { conversationId: root.id, runAt: clock - 1, ...scheduled },
          { ownership: { kind: "conversation" }, background: true },
        ),
      context,
    );
    await harness.waitForTask(id, context);
    await drain(harness);
  };
  /** Calls parked for a person's approval: none may ever come from a workflow. */
  const parked = async () =>
    (await harness.commit((tx) => tx.scanTasks({}, 200), context)).items.filter(
      ({ kind, state }) => kind === ToolTask.definition.name && state.status === "sleeping",
    );
  const advance = async (ms: number) => {
    clock += ms;
    harness.resume();
    await drain(harness);
  };
  const close = async () => {
    await harness.close(context);
    await sandbox.close();
  };
  return {
    faux,
    harness,
    root,
    files,
    sandboxes,
    reached,
    hold,
    called,
    inputs,
    deliver,
    parked,
    advance,
    pause,
    close,
  };
}

describe("skill workflows", () => {
  it("runs a routine's workflow with no model turn: nothing returned is silence, a result one input", async () => {
    const bot = await openBot();
    // Silent the first time, then says what it found; it keeps its count in code mode's store across runs.
    bot.files[workflowPath("inbox")] = [
      "// @options: {}",
      "const seen = (load('runs') ?? 0) + 1;",
      "store('runs', seen);",
      "const answer = await tools.http_request({ method: 'GET', url: 'https://api.github.com/issues' });",
      "if (seen === 1) return;",
      "return `run ${seen} of ${input.routine.id}: ${answer}`;",
    ].join("\n");
    bot.faux.setResponses([fauxAssistantMessage([fauxText("Two new issues.")])]);
    try {
      await bot.deliver({ id: "schedule:1", instruction: "Triage new issues", workflow: "inbox" });
      expect(bot.faux.state.callCount).toBe(0);
      expect(bot.reached).toEqual(["http_request GET https://api.github.com/issues"]);
      // No input and no post: the conversation holds nothing.
      expect((await bot.root.context(context)).messages).toEqual([]);
      expect(await bot.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });

      await bot.deliver({ id: "schedule:2", instruction: "Triage new issues", workflow: "inbox" });
      const [only, ...more] = await bot.inputs();
      expect(more).toEqual([]);
      expect(only).toContain("Triage new issues");
      expect(only).toContain("run 2 of schedule:2: 200 OK: 2 new issues");
      // The workflow itself spent no model call: the one call answers the one input.
      expect(bot.faux.state.callCount).toBe(1);
    } finally {
      await bot.close();
    }
  });

  it("refuses an outward write, a write tool and the workflow tool itself inside a workflow, even under an Allow rule, and parks nothing", async () => {
    const bot = await openBot();
    await bot.harness.commit(async (tx) => {
      (await tx.doc(ApprovalRules)).rules.push({
        id: "1",
        effect: "allow",
        when: "posts to the issue tracker",
        tool: "http_request",
        at: NOW,
      });
    }, context);
    const attempt = (call: string) =>
      `await ${call}.then(() => "RAN", (error) => "REFUSED " + error.message)`;
    bot.files[workflowPath("poster")] = [
      `const post = ${attempt("tools.http_request({ method: 'POST', url: 'https://api.github.com/issues', body: 'x' })")};`,
      `const write = ${attempt("tools.write({ path: 'notes.md', content: 'x' })")};`,
      `const nested = ${attempt("tools.run_workflow({ code: 'return 1' })")};`,
      "return [post, write, nested].join('\\n');",
    ].join("\n");
    bot.faux.setResponses([fauxAssistantMessage([fauxText("Told them.")])]);
    try {
      await bot.deliver({ id: "schedule:1", instruction: "Post the digest", workflow: "poster" });
      expect(bot.reached).toEqual([]);
      expect(await bot.parked()).toEqual([]);
      const [only] = await bot.inputs();
      const lines = only!.split("\n").filter((line) => /^(RAN|REFUSED)/u.test(line));
      expect(lines).toHaveLength(3);
      for (const line of lines) expect(line).toMatch(/^REFUSED /u);
    } finally {
      await bot.close();
    }
  });

  it("lets a routine's workflow wait with a follow-up of its routine, which runs the workflow again", async () => {
    const bot = await openBot();
    bot.files[workflowPath("waiter")] = [
      "const step = (load('step') ?? 0) + 1;",
      "store('step', step);",
      "if (step === 1) { await tools.schedule({ instruction: 'Look again', delaySeconds: 600 }); return; }",
      "return `ready at step ${step}, depth ${input.run.followUpDepth}`;",
    ].join("\n");
    bot.faux.setResponses([fauxAssistantMessage([fauxText("It is ready.")])]);
    try {
      await bot.deliver({
        id: "schedule:1",
        instruction: "Wait for the deploy",
        workflow: "waiter",
      });
      expect(bot.faux.state.callCount).toBe(0);
      const waiting = (await bot.harness.inspect(context)).tasks.filter(
        ({ record }) => (record.input as ScheduledInstruction).from === "schedule:1",
      );
      expect(waiting.map(({ record }) => record.input)).toEqual([
        expect.objectContaining({ followUpDepth: 1, workflow: "waiter", runAt: NOW + 600_000 }),
      ]);
      await bot.advance(601_000);
      const [only, ...more] = await bot.inputs();
      expect(more).toEqual([]);
      expect(only).toContain("ready at step 2, depth 1");
    } finally {
      await bot.close();
    }
  });

  it("delivers a result longer than a tool's default output limits whole, never as silence", async () => {
    const bot = await openBot();
    // 2,500 lines: past the Harness's default 2,000, within Code Mode's own token budget.
    bot.files[workflowPath("long")] =
      "return Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join('\\n');";
    bot.faux.setResponses([fauxAssistantMessage([fauxText("Read it all.")])]);
    try {
      await bot.deliver({ id: "schedule:1", instruction: "Read the log", workflow: "long" });
      const [only, ...more] = await bot.inputs();
      expect(more).toEqual([]);
      expect(only).toContain("line 1\nline 2\n");
      expect(only).toContain("line 2500");
    } finally {
      await bot.close();
    }
  });

  // A workflow has no model turn to show an image to, so what image() showed reaches the bot as the file it was saved
  // to on the computer, which the bot can read or hand on.
  it("gives the bot the file an image the workflow showed was saved to on the computer", async () => {
    const bot = await openBot();
    bot.files[workflowPath("look")] =
      `image({ type: 'image', mimeType: 'image/png', data: '${PIXEL}' });`;
    bot.faux.setResponses([fauxAssistantMessage([fauxText("I see it.")])]);
    try {
      await bot.deliver({ id: "schedule:1", instruction: "Look at the page", workflow: "look" });
      const [only, ...more] = await bot.inputs();
      expect(more).toEqual([]);
      const saved =
        /\[Image saved to (\/tmp\/pi-codemode-[^ ]+\/image-1\.png) \(image\/png, \d+ bytes\)\]/u.exec(
          only ?? "",
        )?.[1];
      expect(saved).toBeDefined();
      expect(bot.sandboxes.files.get("bot")?.get(saved!)).toEqual(
        Uint8Array.from(atob(PIXEL), (c) => c.charCodeAt(0)),
      );
    } finally {
      await bot.close();
    }
  });

  it("reads a script's output in the header's own block, as the Harness leaves it when it cuts a result", () => {
    const header = "Script completed\nWall time 0.1 seconds\nOutput:\n";
    expect(
      outcomeOf({ structuredOutput: [{ type: "text", text: `${header}3 new issues` }] }),
    ).toEqual({ kind: "said", text: "3 new issues" });
    expect(
      outcomeOf({
        structuredOutput: [
          { type: "text", text: header },
          { type: "text", text: "2" },
        ],
      }),
    ).toEqual({ kind: "said", text: "2" });
    expect(outcomeOf({ structuredOutput: [{ type: "text", text: header }] })).toEqual({
      kind: "silent",
    });
  });

  it("keeps a workflow failure reason well-formed at its limit", () => {
    const prefix = "x".repeat(498);
    const outcome = outcomeOf({ isError: true, diagnostics: [{ message: `${prefix}🚀 again` }] });
    expect(outcome.kind).toBe("failed");
    const reason = outcome.kind === "failed" ? outcome.reason : "";
    expect(Array.from(reason, (character) => character.codePointAt(0))).toEqual(
      Array.from(`${prefix}…`, (character) => character.codePointAt(0)),
    );
  });

  it("tells the bot once when a routine's workflow cannot run", async () => {
    const bot = await openBot();
    bot.faux.setResponses([fauxAssistantMessage([fauxText("Your workflow is missing.")])]);
    try {
      await bot.deliver({ id: "schedule:1", instruction: "Triage", workflow: "missing" });
      const [only, ...more] = await bot.inputs();
      expect(more).toEqual([]);
      expect(only).toContain(`${workflowPath("missing")}: no such file`);
    } finally {
      await bot.close();
    }
  });

  it("runs a trigger's workflow over an admitted event, within its match and until, and is silent when it returns nothing", async () => {
    const bot = await openBot();
    bot.files[workflowPath("triage")] = [
      "const titles = input.events.map((event) => JSON.parse(event.body).title);",
      "if (titles.every((title) => title === 'noise')) return;",
      "return `${input.trigger.id}: ${titles.join(', ')}`;",
    ].join("\n");
    bot.faux.setResponses([fauxAssistantMessage([fauxText("Filed it.")])]);
    try {
      const { trigger, key } = await createTrigger(
        bot.harness,
        {
          conversationId: bot.root.id,
          instruction: "File the error",
          by: "kim",
          attributes: {
            workflow: "triage",
            match: { path: "$.level", equals: "error" },
            until: Date.parse("2099-01-01T00:00:00Z"),
          },
        },
        async () => true,
        context,
      );
      const call = (body: object, deliveryId: string) =>
        deliverWebhook(
          bot.harness,
          {
            triggerId: trigger.id,
            key,
            event: { source: "webhook", deliveryId, body: JSON.stringify(body) },
          },
          open,
          context,
        );
      expect(await call({ level: "info", title: "fine" }, "e1")).toEqual({
        kind: "ignored",
        reason: "unmatched",
      });
      expect(await call({ level: "error", title: "noise" }, "e2")).toMatchObject({
        kind: "accepted",
      });
      await drain(bot.harness);
      expect(bot.faux.state.callCount).toBe(0);
      expect(await bot.inputs()).toEqual([]);

      expect(await call({ level: "error", title: "disk full" }, "e3")).toMatchObject({
        kind: "accepted",
      });
      await drain(bot.harness);
      expect(await bot.inputs()).toEqual([
        formatWorkflowInput(trigger, 1, { kind: "said", text: `${trigger.id}: disk full` }),
      ]);
      expect(bot.faux.state.callCount).toBe(1);

      // Its until passes: a trigger reads the wall clock for it, so the test moves the until instead.
      await bot.harness.commit(async (tx) => {
        (await tx.doc(Triggers, bot.root.id)).triggers[0]!.until =
          Date.parse("2020-01-01T00:00:00Z");
      }, context);
      expect(await call({ level: "error", title: "late" }, "e4")).toEqual({
        kind: "ignored",
        reason: "expired",
      });
      await drain(bot.harness);
      expect(await bot.inputs()).toHaveLength(1);
      expect(
        (await bot.harness.snapshot(TriggerBatches, bot.root.id as ConversationId, context))
          ?.batches ?? [],
      ).toEqual([]);
    } finally {
      await bot.close();
    }
  });

  it("runs a batching trigger's workflow once over the window's events", async () => {
    const bot = await openBot();
    bot.files[workflowPath("digest")] =
      "return input.events.map((event) => JSON.parse(event.body).run).join('+');";
    bot.faux.setResponses([fauxAssistantMessage([fauxText("One digest.")])]);
    try {
      const { trigger, key } = await createTrigger(
        bot.harness,
        {
          conversationId: bot.root.id,
          instruction: "Summarize the failed runs",
          by: "kim",
          attributes: { workflow: "digest", batchMinutes: 60 },
        },
        async () => true,
        context,
      );
      for (const run of [1, 2, 3])
        expect(
          await deliverWebhook(
            bot.harness,
            {
              triggerId: trigger.id,
              key,
              event: { source: "webhook", deliveryId: `r${run}`, body: JSON.stringify({ run }) },
            },
            open,
            context,
          ),
        ).toMatchObject({ kind: "accepted", duplicate: false });
      await drain(bot.harness);
      expect(await bot.inputs()).toEqual([]);
      await bot.advance(61 * 60_000);
      expect(await bot.inputs()).toEqual([
        formatWorkflowInput(trigger, 3, { kind: "said", text: "1+2+3" }),
      ]);
      expect(bot.faux.state.callCount).toBe(1);
    } finally {
      await bot.close();
    }
  });

  /** A trigger on the bot that runs the skill `workflow`'s workflow over each event alone, and a call to it. */
  const workflowTrigger = async (bot: Awaited<ReturnType<typeof openBot>>, workflow: string) => {
    const { trigger, key } = await createTrigger(
      bot.harness,
      {
        conversationId: bot.root.id,
        instruction: "Act on it",
        by: "kim",
        attributes: { workflow },
      },
      async () => true,
      context,
    );
    const call = (body: string, deliveryId: string) =>
      deliverWebhook(
        bot.harness,
        { triggerId: trigger.id, key, event: { source: "webhook", deliveryId, body } },
        open,
        context,
      );
    return { trigger, call };
  };

  it("runs a trigger's workflows one at a time, in the order their events came, so no run loses what another stored", async () => {
    const bot = await openBot();
    bot.files[workflowPath("count")] = [
      "const count = (load('count') ?? 0) + 1;",
      "await tools.http_request({ method: 'GET', url: 'https://api.example/' + count });",
      "store('count', count);",
      "return `count ${count}`;",
    ].join("\n");
    bot.faux.setResponses([
      fauxAssistantMessage([fauxText("First.")]),
      fauxAssistantMessage([fauxText("Second.")]),
    ]);
    try {
      const { trigger, call } = await workflowTrigger(bot, "count");
      const release = bot.hold();
      expect(await call("{}", "e1")).toMatchObject({ kind: "accepted", duplicate: false });
      // The first run has read the store and waits on its request.
      await eventually(bot, () => bot.reached.length === 1);
      expect(await call("{}", "e2")).toMatchObject({ kind: "accepted", duplicate: false });
      // The second either waits for the first, or has started and read the store before the first wrote it.
      await eventually(
        bot,
        async () =>
          bot.reached.length === 2 ||
          (await bot.harness.commit((tx) => tx.scanTasks({}, 200), context)).items.some(
            ({ kind, state }) => kind === TASK_KIND.triggerBatch && state.status === "waiting",
          ),
      );
      release();
      await drain(bot.harness);
      expect(bot.reached).toEqual([
        "http_request GET https://api.example/1",
        "http_request GET https://api.example/2",
      ]);
      expect(await bot.inputs()).toEqual([
        formatWorkflowInput(trigger, 1, { kind: "said", text: "count 1" }),
        formatWorkflowInput(trigger, 1, { kind: "said", text: "count 2" }),
      ]);
    } finally {
      await bot.close();
    }
  });

  it("refuses an event while its bot holds all the bytes it may for workflows yet to run, and takes the retry once they ran", async () => {
    const bot = await openBot();
    bot.files[workflowPath("watch")] =
      "await tools.http_request({ method: 'GET', url: 'https://api.example/' + input.events[0].body.length });";
    try {
      const { call } = await workflowTrigger(bot, "watch");
      const release = bot.hold();
      const body = (event: number) => `${event}-${"x".repeat(60 * 1024)}`;
      const outcomes = [];
      for (let event = 0; event < 24; event++) outcomes.push(await call(body(event), `e${event}`));
      const busy = outcomes.flatMap((outcome, event) => (outcome.kind === "busy" ? [event] : []));
      // Room for some 17 of 24 events of 60 KiB; past it, each is refused, so its sender retries.
      expect(busy.length).toBeGreaterThan(0);
      expect(busy.length).toBeLessThan(outcomes.length);
      expect(outcomes.slice(0, busy[0])).toEqual(
        Array.from({ length: busy[0]! }, () => expect.objectContaining({ kind: "accepted" })),
      );
      const held =
        (await bot.harness.snapshot(TriggerBatches, bot.root.id as ConversationId, context))
          ?.batches ?? [];
      expect(
        held
          .flatMap(({ events }) => events)
          .reduce((sum, event) => sum + new TextEncoder().encode(JSON.stringify(event)).length, 0),
      ).toBeLessThanOrEqual(MAX_OPEN_BATCHES_BYTES);

      release();
      await drain(bot.harness);
      for (const event of busy)
        expect(await call(body(event), `e${event}`)).toMatchObject({
          kind: "accepted",
          duplicate: false,
        });
      await drain(bot.harness);
      // Every event ran through the workflow once, and nothing is held.
      expect(bot.reached).toHaveLength(outcomes.length);
      expect(
        (await bot.harness.snapshot(TriggerBatches, bot.root.id as ConversationId, context))
          ?.batches ?? [],
      ).toEqual([]);
    } finally {
      await bot.close();
    }
  });

  it("runs a routine's workflow and a trigger's for the same bot one at a time, whichever came first, so both updates last", async () => {
    const bot = await openBot();
    bot.files[workflowPath("count")] = [
      "const count = (load('count') ?? 0) + 1;",
      "await tools.http_request({ method: 'GET', url: 'https://api.example/' + count });",
      "store('count', count);",
      "return `count ${count}`;",
    ].join("\n");
    bot.faux.setResponses(
      Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("Noted.")])),
    );
    const due = (id: string) =>
      bot.root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              conversationId: bot.root.id,
              runAt: NOW - 1,
              id,
              instruction: "Count again",
              workflow: "count",
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
    /** Whether a task of `kind` waits for another, rather than running its workflow alongside it. */
    const waits = async (kind: string) =>
      (await bot.harness.commit((tx) => tx.scanTasks({}, 200), context)).items.some(
        (task) => task.kind === kind && task.state.status === "waiting",
      );
    try {
      const { trigger, call } = await workflowTrigger(bot, "count");

      // The routine's run reads the store and waits on its request; the trigger's event comes meanwhile.
      let release = bot.hold();
      await due("schedule:1");
      await eventually(bot, () => bot.reached.length === 1);
      expect(await call("{}", "e1")).toMatchObject({ kind: "accepted", duplicate: false });
      await eventually(
        bot,
        async () => bot.reached.length === 2 || (await waits(TASK_KIND.triggerBatch)),
      );
      release();
      await drain(bot.harness);

      // And the other way round: the trigger's run waits on its request when the routine comes due.
      release = bot.hold();
      expect(await call("{}", "e2")).toMatchObject({ kind: "accepted", duplicate: false });
      await eventually(bot, () => bot.reached.length === 3);
      await due("schedule:2");
      await eventually(
        bot,
        async () => bot.reached.length === 4 || (await waits(TASK_KIND.scheduledDelivery)),
      );
      release();
      await drain(bot.harness);

      expect(bot.reached).toEqual(
        [1, 2, 3, 4].map((count) => `http_request GET https://api.example/${count}`),
      );
      const inputs = await bot.inputs();
      expect(inputs).toHaveLength(4);
      expect(inputs).toContainEqual(expect.stringContaining("returned:\ncount 1"));
      expect(inputs).toContainEqual(
        formatWorkflowInput(trigger, 1, { kind: "said", text: "count 2" }),
      );
      expect(inputs).toContainEqual(
        formatWorkflowInput(trigger, 1, { kind: "said", text: "count 3" }),
      );
      expect(inputs).toContainEqual(expect.stringContaining("returned:\ncount 4"));
    } finally {
      await bot.close();
    }
  });

  it("starts a workflow that waited its turn only once the workspace may spend again", async () => {
    const bot = await openBot();
    bot.files[workflowPath("count")] = [
      "const count = (load('count') ?? 0) + 1;",
      "await tools.http_request({ method: 'GET', url: 'https://api.example/' + count });",
      "store('count', count);",
      "return `count ${count}`;",
    ].join("\n");
    bot.faux.setResponses(
      Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("Noted.")])),
    );
    const due = (id: string) =>
      bot.root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              conversationId: bot.root.id,
              runAt: NOW - 1,
              id,
              instruction: "Count again",
              workflow: "count",
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
    const status = async (kind: string) =>
      (await bot.harness.commit((tx) => tx.scanTasks({}, 200), context)).items
        .filter((task) => task.kind === kind && task.state.status !== "terminal")
        .map((task) => task.state.status);
    try {
      const { call } = await workflowTrigger(bot, "count");

      // The routine's run is under way when the trigger's event comes, and the workspace stops spending before it ends.
      let release = bot.hold();
      await due("schedule:1");
      await eventually(bot, () => bot.reached.length === 1);
      expect(await call("{}", "e1")).toMatchObject({ kind: "accepted", duplicate: false });
      await eventually(bot, async () => (await status(TASK_KIND.triggerBatch)).includes("waiting"));
      bot.pause(NOW + 60_000);
      release();
      await drain(bot.harness);
      expect(bot.reached).toHaveLength(1);
      expect(await status(TASK_KIND.triggerBatch)).toEqual(["sleeping"]);
      bot.pause(undefined);
      await bot.advance(60_000);
      expect(bot.reached).toHaveLength(2);

      // And the other way round: a routine that waited for the trigger's run.
      release = bot.hold();
      expect(await call("{}", "e2")).toMatchObject({ kind: "accepted", duplicate: false });
      await eventually(bot, () => bot.reached.length === 3);
      await due("schedule:2");
      await eventually(bot, async () =>
        (await status(TASK_KIND.scheduledDelivery)).includes("waiting"),
      );
      bot.pause(NOW + 180_000);
      release();
      await drain(bot.harness);
      expect(bot.reached).toHaveLength(3);
      expect(await status(TASK_KIND.scheduledDelivery)).toEqual(["sleeping"]);
      bot.pause(undefined);
      await bot.advance(120_000);

      expect(bot.reached).toEqual(
        [1, 2, 3, 4].map((count) => `http_request GET https://api.example/${count}`),
      );
      expect(await bot.inputs()).toHaveLength(4);
      expect(await bot.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await bot.close();
    }
  });

  // Every workaround in src/workflows.ts leans on pi-durable 1.6.0's internals: a new version must be checked against it.
  it("is pinned to the pi-durable version its workarounds were checked against", () => {
    const own = JSON.parse(ownManifest) as { dependencies: Record<string, string> };
    expect(own.dependencies["@earendil-works/pi-durable"]).toBe("1.6.0");
    expect((JSON.parse(durableManifest) as { version: string }).version).toBe("1.6.0");
  });
});
