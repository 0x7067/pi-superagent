import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { runInDurableObject } from "cloudflare:test";
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
  hook,
  LiveDoc,
  MemoryStorage,
  type Storage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import {
  daysLabel,
  firstRunAt,
  formatScheduledInstruction,
  nextRecurrenceRunAt,
  type ScheduleRecurrence,
  type Weekday,
} from "../src/recurrence.ts";
import { createAgent } from "../src/chat.ts";
import { MUTE_CHECK_MS } from "../src/model-spend.ts";
import { drain } from "./drain.ts";
import { uniqueName } from "./names.ts";
import { env } from "./worker-bindings.ts";
import {
  cancelInstruction,
  DeliverScheduledInstruction,
  liveDeliveries,
  PausedSchedules,
  pauseInstruction,
  ScheduleDeliveries,
  RoutineRuns,
  routineOf,
  ScheduledList,
  type ScheduledInstruction,
  testInstruction,
  stopDuplicateDelivery,
} from "../src/schedule.ts";
import {
  createCancelScheduleTool,
  createChangeScheduleTool,
  listSchedulesTool,
  MAX_FOLLOW_UP_DEPTH,
  nothingToReportTool,
  pauseScheduleTool,
  resumeScheduleTool,
  scheduleTool,
} from "../src/tools.ts";

const context = BACKGROUND_CONTEXT;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The instant the harness clock reads unless a test names another. */
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

/** The tool results among a conversation's messages, as a scheduled run leaves them. */
const toolResults = (view: { readonly messages: readonly Message[] }) =>
  view.messages.filter(
    (message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult",
  );

/** The words a message carries: a tool result's text, or an answer's. */
const wordsIn = (message: Message): string => {
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) =>
      part !== null && typeof part === "object" && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
};

describe("scheduled instructions", () => {
  /** A session that carries out scheduled instructions, with a clock the test moves to reach a waiting deadline. */
  const openScheduledSession = async (
    responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
    storage: Storage = new MemoryStorage(),
    delivery = DeliverScheduledInstruction,
  ) => {
    const faux = fauxProvider();
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [delivery],
        tools: [scheduleTool, nothingToReportTool],
      }),
    );
    let clock = NOW;
    const harness = await Harness.open(storage, { models, registry, now: () => clock }, context);
    const root = await harness.root(context);
    await root.configure(
      {
        model: { provider: "faux", modelId: "faux-1" },
        tools: [scheduleTool, nothingToReportTool],
      },
      context,
    );
    /** A delivery due at once, as one leaves the instruction it scheduled waiting. */
    const deliver = (scheduled: {
      readonly id: string;
      readonly instruction: string;
      readonly recurrence?: ScheduleRecurrence;
      readonly followUpDepth?: number;
    }) =>
      root.commit(
        (tx) =>
          tx.createTask(
            delivery,
            { conversationId: root.id, runAt: NOW - 1, ...scheduled },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
    /** The one delivery waiting that the instruction `from` created. */
    const followUpOf = async (from: string) => {
      const waiting = (await harness.inspect(context)).tasks.filter(
        ({ record }) => (record.input as ScheduledInstruction).from === from,
      );
      expect(waiting).toHaveLength(1);
      return waiting[0]!;
    };
    /** Move the clock past a waiting deadline and wake the session, as the host's alarm would. */
    const reach = async (task: TaskId) => {
      clock += 24 * 60 * 60 * 1000;
      harness.resume();
      return await harness.waitForTask(task, context);
    };
    return { harness, root, deliver, followUpOf, reach };
  };

  it.each([false, true])(
    "settles a routine queued behind another generation once (legacy submission %s)",
    async (legacy) => {
      const earlierAnswer = Promise.withResolvers<void>();
      const routineStarted = Promise.withResolvers<void>();
      const routineAnswer = Promise.withResolvers<void>();
      const world = await openScheduledSession([
        async () => {
          await earlierAnswer.promise;
          return fauxAssistantMessage([fauxText("First turn complete.")]);
        },
        async () => {
          routineStarted.resolve();
          await routineAnswer.promise;
          return fauxAssistantMessage([fauxText("Check complete.")]);
        },
      ]);
      const id = "schedule:in-flight";
      const instruction = "Check the delivery once";
      const previousInstruction = "Finish my earlier request";
      try {
        await world.root.submit({ type: "input", content: previousInstruction }, context);
        if (legacy) {
          await world.root.submit(
            { type: "input", content: instruction, requestId: id, whenBusy: "followUp" },
            context,
          );
        }
        const task = await world.deliver({ id, instruction });
        world.harness.resume();
        const waitingState = () => world.harness.getTask(task, context).then((task) => task?.state);
        await expect.poll(waitingState).toMatchObject({
          status: legacy ? "waiting" : "sleeping",
          checkpoint: { phase: "deliver" },
        });
        const firstWait = await waitingState();
        expect(world.harness.wake().at).toBeUndefined();

        earlierAnswer.resolve();
        await routineStarted.promise;
        await expect
          .poll(async () => {
            const state = await waitingState();
            if (firstWait?.status !== "waiting") return state?.status === "sleeping";
            return state?.status === "waiting" && state.on.some((id) => !firstWait.on.includes(id));
          })
          .toBe(true);
        expect(world.harness.wake().at).toBeUndefined();

        routineAnswer.resolve();
        const receipt = await world.harness.waitForTask(task, context);
        expect(receipt.state.outcome.status).toBe("completed");
        const messages = (await world.root.context(context)).messages;
        const inputs = messages.filter((message) => message.role === "user").map(wordsIn);
        expect(inputs).toEqual([previousInstruction, expect.stringContaining(instruction)]);
        expect(messages.filter((message) => message.role === "assistant").map(wordsIn)).toEqual([
          "First turn complete.",
          "Check complete.",
        ]);
        expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      } finally {
        earlierAnswer.resolve();
        routineAnswer.resolve();
        await world.harness.close(context);
      }
    },
  );

  it("finishes a pre-upgrade routine stored as waiting for a generation after reopening", async () => {
    const definition = DeliverScheduledInstruction.definition;
    const priorDelivery = defineTask({
      ...definition,
      phases: {
        ...definition.phases,
        deliver: async (task, runtime, context) => {
          await runtime.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, task.input.conversationId);
            if (live.run === undefined) throw new Error("The legacy input must be running");
            return {
              status: "waiting",
              checkpoint: task.state.checkpoint,
              on: [live.run.taskId],
              policy: "allSettled",
            };
          }, context);
        },
      },
    });
    const id = "schedule:before-upgrade";
    const instruction = "Finish the pre-upgrade check";
    await runInDurableObject(
      env.SESSIONS.getByName(uniqueName("schedule-upgrade")),
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        const started = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        const first = await openScheduledSession(
          [
            async () => {
              started.resolve();
              await answer.promise;
              return fauxAssistantMessage([fauxText("Closed instance must not deliver.")]);
            },
          ],
          await openDurableObjectSqliteStorage(state.storage),
          priorDelivery,
        );
        const admission = await first.root.submit(
          { type: "input", content: instruction, requestId: id },
          context,
        );
        const task = await first.deliver({ id, instruction });
        first.harness.resume();
        try {
          await started.promise;
          await expect
            .poll(async () => (await first.harness.getTask(task, context))?.state)
            .toMatchObject({ status: "waiting", checkpoint: { phase: "deliver" } });
        } finally {
          const closing = first.harness.close(context);
          answer.resolve();
          await closing;
        }

        const second = await openScheduledSession(
          [fauxAssistantMessage([fauxText("Recovered once.")])],
          await openDurableObjectSqliteStorage(state.storage),
        );
        try {
          const receipt = await second.harness.waitForTask(task, context);
          expect(receipt.state.outcome.status).toBe("completed");
          const after = await second.harness.commit(
            (tx) => tx.submissionByRequest(second.root.id, id),
            context,
          );
          expect(after).toMatchObject({ id: admission.id, status: "done" });
          const messages = (await second.root.context(context)).messages;
          expect(messages.filter((message) => message.role === "user").map(wordsIn)).toEqual([
            instruction,
          ]);
          expect(messages.filter((message) => message.role === "assistant").map(wordsIn)).toEqual([
            "Recovered once.",
          ]);
          expect(await second.harness.snapshot(ScheduleDeliveries, context)).toEqual({
            active: [],
          });
        } finally {
          await second.harness.close(context);
        }
      },
    );
  });

  it("lets a scheduled check schedule one follow-up, and runs it at its own deadline", async () => {
    const world = await openScheduledSession([
      // The check must look again later: one run cannot wait, so it schedules the next look.
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Look again at whether the auto-merge fired",
            delaySeconds: 1800,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Looking again in thirty minutes.")]),
      // The follow-up's own run, with something to tell.
      fauxAssistantMessage([fauxText("The auto-merge fired.")]),
    ]);
    try {
      const delivery = await world.deliver({
        id: "schedule:due",
        instruction: "Check whether the auto-merge fired",
      });
      await world.harness.waitForTask(delivery, context);

      const followUp = await world.followUpOf("schedule:due");
      expect(followUp.state.kind).toBe("sleeping");
      expect(followUp.record.input).toEqual({
        id: expect.stringMatching(/^schedule:\d+$/),
        conversationId: world.root.id,
        instruction: "Look again at whether the auto-merge fired",
        runAt: NOW + 1_800_000,
        from: "schedule:due",
        followUpDepth: 1,
      });
      // Handed over rather than multiplied: nothing is delivering, and the follow-up waits like any other instruction.
      expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      const created = toolResults(await world.root.context(context)).map(wordsIn);
      expect(created).toHaveLength(1);
      expect(created[0]).toContain("Look again at whether the auto-merge fired");

      await world.reach(followUp.record.id);

      const messages = (await world.root.context(context)).messages;
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: "Scheduled instruction due now: Look again at whether the auto-merge fired",
          }),
          expect.objectContaining({
            role: "assistant",
            content: [expect.objectContaining({ text: "The auto-merge fired." })],
          }),
        ]),
      );
      expect(
        toolResults(await world.root.context(context)).every((result) => result.isError !== true),
      ).toBe(true);
      expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await world.harness.close(context);
    }
  });

  it("allows two follow-ups in a run and refuses the third", async () => {
    const world = await openScheduledSession([
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", { instruction: "Look again soon", delaySeconds: 600 }),
          fauxToolCall("schedule", { instruction: "And once more", delaySeconds: 1200 }),
          fauxToolCall("schedule", { instruction: "And a third time", delaySeconds: 1800 }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Looking again soon.")]),
    ]);
    try {
      const delivery = await world.deliver({
        id: "schedule:due",
        instruction: "Check whether the auto-merge fired",
      });
      await world.harness.waitForTask(delivery, context);

      // Two follow-ups in one run, so a check that must look again twice — the auto-merge, then the deploy — is not
      // refused mid-run; the third is refused in a sentence that names the bound.
      const followUps = (await world.harness.inspect(context)).tasks.filter(
        ({ record }) => (record.input as ScheduledInstruction).from === "schedule:due",
      );
      expect(followUps).toHaveLength(2);
      const results = toolResults(await world.root.context(context));
      expect(results).toHaveLength(3);
      const refused = results.filter((result) => result.isError === true).map(wordsIn);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain("may create 2 follow-ups at most");
    } finally {
      await world.harness.close(context);
    }
  });

  it("refuses a follow-up chain deeper than the limit, naming the limit", async () => {
    const responses: AssistantMessage[] = [];
    // Four looks: each schedules the next, and the fourth is refused a fifth.
    for (let look = 0; look < 4; look += 1) {
      responses.push(
        fauxAssistantMessage(
          [
            fauxToolCall("schedule", {
              instruction: "Check the oven again",
              delaySeconds: 600,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Looking again in ten minutes.")]),
      );
    }
    const world = await openScheduledSession(responses);
    try {
      const delivery = await world.deliver({ id: "schedule:due", instruction: "Check the oven" });
      await world.harness.waitForTask(delivery, context);

      let from = "schedule:due";
      for (const depth of [1, 2, 3]) {
        const followUp = await world.followUpOf(from);
        expect(followUp.record.input).toMatchObject({ from, followUpDepth: depth });
        from = (followUp.record.input as ScheduledInstruction).id;
        await world.reach(followUp.record.id);
      }

      const refused = toolResults(await world.root.context(context))
        .filter((result) => result.isError === true)
        .map(wordsIn);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain(`may go ${MAX_FOLLOW_UP_DEPTH} deep at most`);
      const scheduled = (
        await world.root.commit(
          (tx) => tx.scanTasks({ kind: DeliverScheduledInstruction.definition.name }, 20),
          context,
        )
      ).items.map((task) => (task.input as ScheduledInstruction).id);
      // The check and its three follow-ups: the fourth look was refused, so no fifth instruction exists.
      expect(scheduled).toEqual(expect.arrayContaining(["schedule:due"]));
      expect(scheduled).toHaveLength(1 + MAX_FOLLOW_UP_DEPTH);
      expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await world.harness.close(context);
    }
  });

  it("refuses work a scheduled delivery does not own", async () => {
    const world = await openScheduledSession([
      // A check reaching for work that is not a follow-up of itself: another instruction's recurrence, and one of
      // its own.
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            { instruction: "Check the oven", sourceScheduleId: "schedule:elsewhere" },
            { id: "stray-source" },
          ),
          fauxToolCall(
            "schedule",
            {
              instruction: "Check the oven",
              delaySeconds: 600,
              recurrence: { cadence: { unit: "hour", interval: 1 }, timezone: "UTC" },
            },
            { id: "recurring-follow-up" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("I could not schedule that.")]),
      // A person's own turn while a delivery is active still may not start one.
      fauxAssistantMessage(
        [fauxToolCall("schedule", { instruction: "Check the oven", delaySeconds: 600 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Here is your answer.")]),
    ]);
    try {
      const delivery = await world.deliver({ id: "schedule:due", instruction: "Check the oven" });
      await world.harness.waitForTask(delivery, context);

      // The delivery recorded as running, as it is before its input runs, and a person's turn running beside it.
      await world.root.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        deliveries.active.push({
          scheduleId: "schedule:due",
          conversationId: world.root.id,
          instruction: "Check the oven",
          runAt: NOW - 1,
        });
      }, context);
      const submission = await world.root.submit(
        { type: "input", content: "What is the answer?" },
        context,
      );
      await submission.wait(context);

      const refused = toolResults(await world.root.context(context))
        .filter((result) => result.isError === true)
        .map(wordsIn);
      expect(refused).toHaveLength(3);
      expect(refused[0]).toContain("does not identify an active scheduled delivery");
      expect(
        refused.some((text) => text.includes("arms its own next occurrence when it runs")),
      ).toBe(true);
      expect(refused.some((text) => text.includes("only to create a follow-up of itself"))).toBe(
        true,
      );
      // Nothing was scheduled behind the delivery's back: no follow-up, and nothing from the person's turn.
      const scheduled = (
        await world.root.commit(
          (tx) => tx.scanTasks({ kind: DeliverScheduledInstruction.definition.name }, 20),
          context,
        )
      ).items.map((task) => (task.input as ScheduledInstruction).id);
      expect(scheduled).toEqual(["schedule:due"]);
    } finally {
      await world.harness.close(context);
    }
  });

  it("cancels a follow-up like any other instruction, leaving nothing behind", async () => {
    const world = await openScheduledSession([
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Look again at whether the auto-merge fired",
            delaySeconds: 1800,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Looking again in thirty minutes.")]),
    ]);
    try {
      const delivery = await world.deliver({
        id: "schedule:due",
        instruction: "Check whether the auto-merge fired",
      });
      await world.harness.waitForTask(delivery, context);
      const followUp = await world.followUpOf("schedule:due");

      expect(await world.harness.abortTask(followUp.record.id, context)).toBe("marked");
      const settled = await world.harness.waitForTask(followUp.record.id, context);
      expect(settled.state).toMatchObject({
        status: "terminal",
        outcome: { status: "aborted" },
      });
      expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      // A cancelled instruction delivers nothing, even once its deadline passes.
      world.harness.resume();
      expect((await world.harness.getTask(followUp.record.id, context))?.state.status).toBe(
        "terminal",
      );
      expect(
        (await world.root.context(context)).messages.some(
          (message) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.includes("Look again at whether the auto-merge fired"),
        ),
      ).toBe(false);
    } finally {
      await world.harness.close(context);
    }
  });

  it("ends a silent check with no chat message, keeps its run as the record, and refuses to end what is not scheduled", async () => {
    const now = NOW;
    const faux = fauxProvider();
    // The whole silent check: one round that reads nothing to report and ends the run, leaving no answer text.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "quiet" })], {
        stopReason: "toolUse",
      }),
      // A recurring silent check: the successor first, then the end of the run.
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            { instruction: "Check the oven", sourceScheduleId: "schedule:recurring-quiet" },
            { id: "next" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "quiet-2" })], {
        stopReason: "toolUse",
      }),
      // A scheduled check with something to say still answers in the conversation.
      fauxAssistantMessage([fauxText("The oven is off; nothing is baking.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool, nothingToReportTool],
      }),
    );
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => NOW },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.configure(
        {
          model: { provider: "faux", modelId: "faux-1" },
          tools: [scheduleTool, nothingToReportTool],
        },
        context,
      );
      const deliver = (scheduled: {
        readonly id: string;
        readonly instruction: string;
        readonly recurrence?: {
          readonly cadence: { readonly unit: "minute"; readonly interval: number };
          readonly timezone: string;
        };
      }) =>
        root.commit(
          (tx) =>
            tx.createTask(
              DeliverScheduledInstruction,
              { conversationId: root.id, runAt: now - 1, ...scheduled },
              { ownership: { kind: "conversation" }, background: true },
            ),
          context,
        );

      const quiet = await deliver({ id: "schedule:quiet", instruction: "Check the oven" });
      await harness.waitForTask(quiet, context);
      const recurring = await deliver({
        id: "schedule:recurring-quiet",
        instruction: "Check the oven",
        recurrence: { cadence: { unit: "minute", interval: 1 }, timezone: "Europe/Vienna" },
      });
      await harness.waitForTask(recurring, context);
      const reporting = await deliver({ id: "schedule:reporting", instruction: "Check the oven" });
      await harness.waitForTask(reporting, context);

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      const entries = (
        await root.commit((tx) => tx.scanEntries({ conversationId: root.id }, 50), context)
      ).items;
      const textOf = (entry: (typeof entries)[number]): string => {
        const message = entry.model?.[0];
        return message !== undefined && message.role === "assistant"
          ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
          : "";
      };
      const answers = entries.filter(
        (entry) => entry.kind === "pi.assistant" && textOf(entry) !== "",
      );
      // One message in the whole conversation: the reporting check's answer. The two silent checks left none.
      expect(answers).toHaveLength(1);
      expect(textOf(answers[0]!)).toBe("The oven is off; nothing is baking.");
      // A silent check's own rows are the record that it ran: its tool call and result stay in the transcript.
      const callsOf = (entry: (typeof entries)[number]): string[] => {
        const message = entry.model?.[0];
        if (message === undefined || typeof message.content === "string") return [];
        return message.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
      };
      const quietRounds = entries.filter(
        (entry) => entry.kind === "pi.assistant" && callsOf(entry).includes("nothing_to_report"),
      );
      expect(quietRounds).toHaveLength(2);
      const results = entries.filter((entry) => entry.kind === "pi.tool-result");
      expect(
        results.some(
          (entry) => (entry.model?.[0] as { isError?: boolean } | undefined)?.isError === true,
        ),
      ).toBe(false);

      // The recurring silent check still scheduled its successor before it ended.
      const deliveries = (
        await root.commit(
          (tx) => tx.scanTasks({ kind: DeliverScheduledInstruction.definition.name }, 10),
          context,
        )
      ).items.map((task) => (task.input as { id?: string }).id);
      expect(deliveries).toEqual(
        expect.arrayContaining([
          "schedule:quiet",
          "schedule:recurring-quiet",
          "schedule:reporting",
        ]),
      );
      expect(deliveries).toHaveLength(4);
      expect(
        deliveries.find(
          (id) =>
            id !== undefined &&
            !id.startsWith("schedule:quiet") &&
            id !== "schedule:quiet" &&
            id !== "schedule:recurring-quiet" &&
            id !== "schedule:reporting",
        ),
      ).toBeDefined();
    } finally {
      await harness.close(context);
    }
  });

  it("refuses to end a turn that is not a scheduled instruction's, so a person's request keeps its answer", async () => {
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "stray" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Here is your answer.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
      defineExtension({ name: "schedule", tasks: [], tools: [nothingToReportTool] }),
    );
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => NOW },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [nothingToReportTool] },
        context,
      );
      const submission = await root.submit(
        { type: "input", content: "What is the answer?" },
        context,
      );
      const settled = await submission.wait(context);
      expect(settled.status).toBe("done");
      const entries = (
        await root.commit((tx) => tx.scanEntries({ conversationId: root.id }, 10), context)
      ).items;
      const wordsOf = (entry: (typeof entries)[number]): string => {
        const message = entry.model?.[0];
        if (message === undefined || typeof message.content === "string") return "";
        return message.content
          .flatMap((part) => (part.type === "text" ? [String(part.text)] : []))
          .join("");
      };
      const stray = entries.find(
        (entry) =>
          entry.kind === "pi.tool-result" && wordsOf(entry).includes("no scheduled instruction"),
      );
      expect(stray?.model?.[0] as { isError?: boolean } | undefined).toMatchObject({
        isError: true,
      });
      expect(
        entries.some(
          (entry) => entry.kind === "pi.assistant" && wordsOf(entry) === "Here is your answer.",
        ),
      ).toBe(true);
    } finally {
      await harness.close(context);
    }
  });

  it("does not end a person's turn that a scheduled input queues behind; it ends its own turn quietly", async () => {
    const now = NOW;
    const faux = fauxProvider();
    faux.setResponses([
      // The person's turn tries the quiet end early, while the scheduled instruction is only queued behind it.
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "early" })], {
        stopReason: "toolUse",
      }),
      // Refused, the person's turn answers.
      fauxAssistantMessage([fauxText("Here is your answer.")]),
      // The scheduled instruction's own turn then ends quietly.
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "quiet" })], {
        stopReason: "toolUse",
      }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool, nothingToReportTool],
      }),
    );
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => NOW },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [nothingToReportTool] },
        context,
      );
      // The committed state the queueing race produces: the delivery marked itself active before its input ran,
      // and the conversation's running turn is a person's request. The guard must name whose turn it is ending.
      await root.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        deliveries.active.push({
          scheduleId: "schedule:due",
          conversationId: root.id,
          instruction: "Check the oven",
          runAt: now - 1,
        });
      }, context);
      const submission = await root.submit(
        { type: "input", content: "What is the answer?" },
        context,
      );
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error(`the person's turn did not answer (${settled.status})`);
      const answer = await root.commit((tx) => tx.entry(settled.answer), context);
      const message = answer?.model?.[0];
      expect(
        message !== undefined &&
          typeof message.content !== "string" &&
          message.content.some(
            (part) => part.type === "text" && part.text === "Here is your answer.",
          ),
      ).toBe(true);
      const entries = (
        await root.commit((tx) => tx.scanEntries({ conversationId: root.id }, 20), context)
      ).items;
      const wordsOf = (entry: (typeof entries)[number]): string => {
        const first = entry.model?.[0];
        if (first === undefined || typeof first.content === "string") return "";
        return first.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("")
          .trim();
      };
      const refusal = entries.find(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          wordsOf(entry).includes("the turn that called it is not one"),
      );
      expect(refusal?.model?.[0] as { isError?: boolean } | undefined).toMatchObject({
        isError: true,
      });

      // The real delivery, created once the person's turn is over: its input is placed, its run ends quietly.
      await root.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        const index = deliveries.active.findIndex(
          ({ scheduleId }) => scheduleId === "schedule:due",
        );
        if (index !== -1) deliveries.active.splice(index, 1);
      }, context);
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:own",
              conversationId: root.id,
              instruction: "Check the oven",
              runAt: now - 1,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
      await harness.waitForTask(delivery, context);

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      const after = (
        await root.commit((tx) => tx.scanEntries({ conversationId: root.id }, 20), context)
      ).items;
      // One chat message in the whole conversation: the person's answer. The scheduled instruction left none.
      expect(
        after.filter((entry) => entry.kind === "pi.assistant" && wordsOf(entry) !== ""),
      ).toEqual([expect.objectContaining({ id: answer?.id })]);
      const quiet = after.find(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          wordsOf(entry).includes("The scheduled instruction is complete"),
      );
      expect(quiet?.model?.[0] as { isError?: boolean } | undefined).toMatchObject({
        isError: false,
      });
    } finally {
      await harness.close(context);
    }
  });

  it("arms a recurring instruction's next occurrence without a model turn", async () => {
    const world = await openScheduledSession([
      // The check answers and schedules nothing: its next occurrence is already armed, in code.
      fauxAssistantMessage([fauxText("The oven is cold; nothing to report.")]),
    ]);
    try {
      const delivery = await world.deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      await world.harness.waitForTask(delivery, context);

      // The next occurrence waits, armed when this one started rather than by the run's own call.
      const next = await world.followUpOf("schedule:oven");
      expect(next.record.input).toMatchObject({
        conversationId: world.root.id,
        instruction: "Check the oven",
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
        from: "schedule:oven",
      });
      expect(next.state.kind).toBe("sleeping");
      // A day after the deadline it follows, not after the moment it ran.
      expect((next.record.input as ScheduledInstruction).runAt).toBe(NOW - 1 + 24 * 60 * 60 * 1000);
      // The run itself scheduled nothing: no tool call, so no model turn keeps the chain alive.
      expect(toolResults(await world.root.context(context))).toHaveLength(0);
      expect(await world.harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await world.harness.close(context);
    }
  });

  it("stores recurrence policy and atomically creates one successor", async () => {
    const now = NOW;
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            {
              instruction: "Check the oven",
              sourceScheduleId: "schedule:recurring",
            },
            { id: "next-1" },
          ),
          fauxToolCall(
            "schedule",
            {
              instruction: "Check the oven",
              sourceScheduleId: "schedule:recurring",
            },
            { id: "next-2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Checked; the next check is scheduled.")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: [scheduleTool],
      }),
    );

    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => NOW },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.configure(
        { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool] },
        context,
      );
      const recurrence = {
        cadence: { unit: "minute" as const, interval: 1 },
        timezone: "Europe/Vienna",
      };
      const scheduled = {
        id: "schedule:recurring",
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: now - 1,
        recurrence,
      };
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(DeliverScheduledInstruction, scheduled, {
            ownership: { kind: "conversation" },
            background: true,
          }),
        context,
      );

      await harness.waitForTask(delivery, context);

      const pending = (await harness.inspect(context)).tasks.filter(
        ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
      );
      expect(pending).toHaveLength(1);
      const next = pending[0]?.record.input as { runAt: number };
      expect(pending[0]?.record.input).toEqual({
        id: expect.stringMatching(/^schedule:\d+$/),
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: expect.any(Number),
        recurrence,
        // The next occurrence is armed by the delivery itself, so a chain reads back to the instruction it follows.
        from: "schedule:recurring",
        // And it stays an occurrence of the same routine, whose run history it shares.
        routine: "schedule:recurring",
      });
      // One minute after the deadline it follows, not after the moment it ran.
      expect(next.runAt).toBe(now - 1 + 60_000);
      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      const messages = (await root.context(context)).messages;
      const toolResults = messages.filter(
        (message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
          message.role === "toolResult",
      );
      expect(toolResults).toHaveLength(2);
      expect(toolResults.every((result) => result.isError !== true)).toBe(true);
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: formatScheduledInstruction(scheduled),
          }),
        ]),
      );
    } finally {
      await harness.close(context);
    }
  });

  it("derives recurring deadlines from the previous deadline across delays and DST", async () => {
    const cases = [
      {
        name: "minutes skip elapsed occurrences",
        previous: "2026-01-01T10:00:00.000Z",
        now: "2026-01-01T10:05:00.000Z",
        expected: "2026-01-01T10:06:00.000Z",
        cadence: { unit: "minute" as const, interval: 2 },
        timezone: "UTC",
      },
      {
        name: "hours use fixed elapsed durations",
        previous: "2026-01-01T10:00:00.000Z",
        now: "2026-01-01T15:30:00.000Z",
        expected: "2026-01-01T16:00:00.000Z",
        cadence: { unit: "hour" as const, interval: 2 },
        timezone: "Europe/Vienna",
      },
      {
        name: "days preserve wall time and skip a delayed DST occurrence",
        previous: "2026-03-28T08:00:00.000Z",
        now: "2026-03-29T07:30:00.000Z",
        expected: "2026-03-30T07:00:00.000Z",
        cadence: { unit: "day" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "DST gaps advance from the resolved elapsed occurrence",
        previous: "2026-03-28T01:30:00.000Z",
        now: "2026-03-29T02:00:00.000Z",
        expected: "2026-03-30T01:30:00.000Z",
        cadence: { unit: "day" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "weeks preserve wall time across DST",
        previous: "2026-03-22T08:00:00.000Z",
        now: "2026-03-22T09:00:00.000Z",
        expected: "2026-03-29T07:00:00.000Z",
        cadence: { unit: "week" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
      {
        name: "months clamp to the target calendar month",
        previous: "2026-01-31T08:00:00.000Z",
        now: "2026-01-31T10:00:00.000Z",
        expected: "2026-02-28T08:00:00.000Z",
        cadence: { unit: "month" as const, interval: 1 },
        timezone: "Europe/Vienna",
      },
    ];

    for (const testCase of cases) {
      const now = Date.parse(testCase.now);
      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("schedule", {
              instruction: testCase.name,
              sourceScheduleId: "schedule:calendar",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Scheduled the next occurrence.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      registry.install(
        defineExtension({
          name: "schedule",
          tasks: [DeliverScheduledInstruction],
          tools: [scheduleTool],
        }),
      );
      const harness = await Harness.open(
        new MemoryStorage(),
        { models, registry, now: () => now },
        context,
      );
      try {
        const root = await harness.root(context);
        await root.configure(
          { model: { provider: "faux", modelId: "faux-1" }, tools: [scheduleTool] },
          context,
        );
        const delivery = await root.commit(
          (tx) =>
            tx.createTask(
              DeliverScheduledInstruction,
              {
                id: "schedule:calendar",
                conversationId: root.id,
                instruction: testCase.name,
                runAt: Date.parse(testCase.previous),
                recurrence: {
                  cadence: testCase.cadence,
                  timezone: testCase.timezone,
                },
              },
              { ownership: { kind: "conversation" }, background: true },
            ),
          context,
        );

        await harness.waitForTask(delivery, context);

        const successors = (await harness.inspect(context)).tasks.filter(
          ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
        );
        expect({
          name: testCase.name,
          runAt: (successors[0]?.record.input as { runAt?: number } | undefined)?.runAt,
        }).toEqual({ name: testCase.name, runAt: Date.parse(testCase.expected) });
      } finally {
        await harness.close(context);
      }
    }
  });

  it("cleans up an active delivery when submission fails unexpectedly", async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction] }));
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: createModels(), registry, now: () => NOW },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.submit(
        {
          type: "write",
          requestId: "schedule:collision",
          entry: { kind: "collision" },
        },
        context,
      );
      const delivery = await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:collision",
              conversationId: root.id,
              instruction: "Cannot be submitted",
              runAt: NOW - 1,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );

      await harness.waitForTask(delivery, context);

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await harness.close(context);
    }
  });
});

describe("the list of scheduled instructions", () => {
  const kind = DeliverScheduledInstruction.definition.name;
  const task = (
    id: string,
    runAt: number,
    options: {
      instruction?: string;
      phase?: string;
      status?: string;
      kind?: string;
      cadence?: { unit: string; interval: number };
    } = {},
  ) => ({
    kind: options.kind ?? kind,
    input: {
      id,
      instruction: options.instruction ?? "Check the oven",
      runAt,
      ...(options.cadence === undefined
        ? {}
        : { recurrence: { cadence: options.cadence, timezone: "UTC" } }),
    },
    state: { status: options.status ?? "sleeping", checkpoint: { phase: options.phase ?? "mark" } },
  });

  it("lists what waits, soonest first, with the cadence of a recurring instruction", () => {
    const list = new ScheduledList();
    expect(list.track(task("schedule:b", NOW + 2_000))).toBe(true);
    expect(
      list.track(task("schedule:a", NOW + 1_000, { cadence: { unit: "day", interval: 1 } })),
    ).toBe(true);
    expect(
      list.track(
        task("schedule:c", NOW + 3_000, {
          cadence: { unit: "week", interval: 2 },
          status: "pending",
        }),
      ),
    ).toBe(true);

    expect(list.list()).toEqual([
      {
        id: "schedule:a",
        title: "Check the oven",
        instruction: "Check the oven",
        nextAt: NOW + 1_000,
        every: "day",
        routine: "schedule:a",
      },
      {
        id: "schedule:b",
        title: "Check the oven",
        instruction: "Check the oven",
        nextAt: NOW + 2_000,
        routine: "schedule:b",
      },
      {
        id: "schedule:c",
        title: "Check the oven",
        instruction: "Check the oven",
        nextAt: NOW + 3_000,
        every: "2 weeks",
        routine: "schedule:c",
      },
    ]);
  });

  it("drops an instruction once it is delivering, and says nothing for an unchanged one", () => {
    const list = new ScheduledList();
    list.track(task("schedule:a", NOW + 1_000));
    expect(list.track(task("schedule:a", NOW + 1_000))).toBe(false);

    expect(list.track(task("schedule:a", NOW + 1_000, { phase: "mark", status: "running" }))).toBe(
      true,
    );
    expect(list.list()).toEqual([]);
    // Nothing was listed, so nothing changed.
    expect(list.track(task("schedule:a", NOW + 1_000, { phase: "deliver" }))).toBe(false);
  });

  it("keeps an instruction listed while it goes from pending through its wait phase to sleeping", () => {
    const list = new ScheduledList();
    expect(list.track(task("schedule:a", NOW + 1_000, { status: "pending", phase: "wait" }))).toBe(
      true,
    );
    // Starting its sleep: still waiting, unchanged for a person.
    expect(list.track(task("schedule:a", NOW + 1_000, { status: "running", phase: "wait" }))).toBe(
      false,
    );
    expect(list.list()).toHaveLength(1);
    expect(list.track(task("schedule:a", NOW + 1_000, { status: "sleeping" }))).toBe(false);
    expect(list.list()).toHaveLength(1);
    // Only delivering, done or cancelled takes it off.
    expect(list.track(task("schedule:a", NOW + 1_000, { status: "running", phase: "mark" }))).toBe(
      true,
    );
    expect(list.list()).toEqual([]);
  });

  it("keeps the first line of a schedule title well-formed at its limit", () => {
    const list = new ScheduledList();
    const prefix = "a".repeat(118);
    list.track(task("schedule:title", NOW + 1_000, { instruction: `${prefix}🚀 again\nnext` }));
    const [scheduled] = list.list();
    expect(Array.from(scheduled!.title, (character) => character.codePointAt(0))).toEqual(
      Array.from(`${prefix}…`, (character) => character.codePointAt(0)),
    );
  });

  it("ignores other tasks and shortens a long first line to a title", () => {
    const list = new ScheduledList();
    expect(list.track(task("other", NOW + 1_000, { kind: "app.other" }))).toBe(false);
    list.track(
      task("schedule:long", NOW + 1_000, { instruction: `${"x".repeat(300)}\nsecond line` }),
    );

    const [only] = list.list();
    expect(Array.from(only!.title)).toHaveLength(120);
    expect(only!.title.endsWith("…")).toBe(true);
  });
});

/** Opens a session whose conversation carries the schedule tools, as the chat agent does. */
async function openScheduleTools(due?: () => { until: number } | undefined) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let clock = NOW;
  const tools = [
    scheduleTool,
    listSchedulesTool,
    nothingToReportTool,
    // The session hands its open Harness in, as `createAgent` does; the tools that end a task need it.
    createCancelScheduleTool(() => session),
    createChangeScheduleTool(() => session),
    pauseScheduleTool,
    resumeScheduleTool,
  ];
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "schedule",
      tasks: [DeliverScheduledInstruction],
      tools,
      hooks: due === undefined ? [] : [hook(DeliverScheduledInstruction, { due })],
    }),
  );
  const session = await Harness.open(
    new MemoryStorage(),
    { models, registry, now: () => clock },
    context,
  );
  const main = await session.createConversation({ ownership: { kind: "ownerless" } }, context);
  await main.configure({ model: { provider: "faux", modelId: "faux-1" }, tools }, context);

  /** Seeds one delivery task, as `schedule` creates it. */
  const deliver = (scheduled: {
    readonly id: string;
    readonly instruction: string;
    readonly runAt: number;
    readonly recurrence?: ScheduleRecurrence;
  }) =>
    main.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          { conversationId: main.id, ...scheduled },
          { ownership: { kind: "conversation" }, background: true },
        ),
      context,
    );

  /** Says something to the agent and lets the run it starts finish, tool rounds included. */
  const ask = async (text: string) => {
    const settled = await (
      await main.submit({ type: "input", content: text }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
  };

  /** Every tool result in the conversation, oldest first, as the model reads it. */
  const results = async (): Promise<Array<{ text: string; isError: boolean }>> => {
    const entries = (
      await main.commit((tx) => tx.scanEntries({ conversationId: main.id }, 200), context)
    ).items
      .slice()
      .reverse();
    return entries.flatMap((entry) => {
      const message = entry.model?.[0];
      if (message?.role !== "toolResult") return [];
      return [
        {
          text: message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join(""),
          isError: message.isError === true,
        },
      ];
    });
  };

  /** The delivery tasks the session still holds, as the Activity list reads them. */
  const live = () =>
    session
      .inspect(context)
      .then(({ tasks }) =>
        tasks
          .map(({ record }) => record)
          .filter((record) => record.kind === DeliverScheduledInstruction.definition.name),
      );

  /** What the agent said in the conversation, oldest first. */
  const answers = async (): Promise<string[]> => {
    const entries = (
      await main.commit((tx) => tx.scanEntries({ conversationId: main.id }, 200), context)
    ).items
      .slice()
      .reverse();
    return entries.flatMap((entry) => {
      const message = entry.model?.[0];
      if (message?.role !== "assistant") return [];
      return [
        message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      ].filter((text) => text !== "");
    });
  };

  return {
    faux,
    session,
    main,
    deliver,
    ask,
    results,
    answers,
    live,
    /** Moves the Harness clock, as a host's alarm does when a deadline arrives. */
    setClock: (at: number) => {
      clock = at;
    },
  };
}

describe("testing a routine", () => {
  it.each([false, true])("runs once without moving its schedule (paused=%s)", async (paused) => {
    const { faux, session, main, deliver, answers, live } = await openScheduleTools();
    const id = "schedule:existing";
    const runAt = NOW + DAY_MS;
    faux.setResponses([fauxAssistantMessage([fauxText("Checked the oven.")])]);
    try {
      const original = {
        id,
        instruction: "Check the oven",
        runAt,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" } as const,
      };
      await deliver(original);
      if (paused) await session.commit((tx) => pauseInstruction(tx, id), context);
      const runTest = (routine: string) =>
        session.commit((tx) => testInstruction(tx, routine, NOW), context);
      expect(await runTest("schedule:missing")).toBe("missing");
      expect(await Promise.all([runTest(id), runTest(id)])).toEqual(["started", "already"]);
      await drain(session);
      expect(await answers()).toEqual(["Checked the oven."]);
      const runs = await session.commit(async (tx) => {
        const history = await tx.doc(RoutineRuns, main.id, id, null);
        return history.runs.map((run) => ({ ...run }));
      }, context);
      expect(runs).toEqual([
        { id: expect.stringContaining("test:"), at: NOW, outcome: "succeeded" },
      ]);
      expect((await live()).map(({ input }) => input)).toEqual([
        { ...original, conversationId: main.id },
      ]);
      const document = await session.snapshot(PausedSchedules, context);
      expect(document?.paused).toEqual(paused ? [{ ...original, conversationId: main.id }] : []);
    } finally {
      await session.close(context);
    }
  });
});

describe("the schedule tools", () => {
  it("lists what is scheduled with its id, its words, when it is next due and its cadence", async () => {
    const { faux, session, main, deliver, ask, results } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("list_schedules", {}, { id: "list" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Two things are scheduled.")]),
    ]);
    try {
      await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW + 120_000,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Vienna" },
      });
      await deliver({
        id: "schedule:water",
        instruction: "Water the plants",
        runAt: NOW + 3_600_000,
      });

      await ask("What is scheduled?");

      expect((await results()).at(-1)).toEqual({
        isError: false,
        text:
          "2 instructions are scheduled in this conversation:\n" +
          '- schedule:oven: "Check the oven" — every day, in 2 minutes, on 2026-01-01 at 01:02 Europe/Vienna.\n' +
          '- schedule:water: "Water the plants" — once, in 1 hour, on 2026-01-01 at 01:00 UTC.',
      });
      expect(await session.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await session.close(context);
    }
  });

  it("says plainly that nothing is scheduled", async () => {
    const { faux, session, ask, results } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("list_schedules", {}, { id: "list" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Nothing is.")]),
    ]);
    try {
      await ask("What is scheduled?");
      expect((await results()).at(-1)).toEqual({
        isError: false,
        text: "Nothing is scheduled in this conversation.",
      });
    } finally {
      await session.close(context);
    }
  });

  it("cancels a one-off instruction, says it was already cancelled when asked again, and refuses a stranger's id", async () => {
    const { faux, session, deliver, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:water" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Cancelled.")]),
      fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:water" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("It was already cancelled.")]),
      fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:unknown" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("No such instruction.")]),
    ]);
    try {
      await deliver({
        id: "schedule:water",
        instruction: "Water the plants",
        runAt: NOW + 3_600_000,
      });

      await ask("Cancel the plant reminder.");
      expect((await results()).at(-1)).toEqual({
        isError: false,
        text: 'Cancelled "schedule:water". It will not run again.',
      });
      // It never runs, and its task is gone from the live list a person's Activity reads.
      expect(await live()).toEqual([]);
      expect(session.wake().at).toBeUndefined();

      await ask("Cancel it again.");
      expect((await results()).at(-1)).toEqual({
        isError: false,
        text: '"schedule:water" was already cancelled; nothing is scheduled under it.',
      });

      const other = await session.createConversation({ ownership: { kind: "ownerless" } }, context);
      await other.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              conversationId: other.id,
              id: "schedule:unknown",
              instruction: "Water the bonsai",
              runAt: NOW + 3_600_000,
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        context,
      );
      await ask("Cancel the unknown one.");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect((await results()).at(-1)?.text).toContain(
        '"schedule:unknown" names no scheduled instruction in this conversation',
      );
      expect(await session.commit((tx) => liveDeliveries(tx, other.id), context)).toEqual([
        expect.objectContaining({
          instruction: expect.objectContaining({ id: "schedule:unknown" }),
        }),
      ]);
    } finally {
      await session.close(context);
    }
  });

  it("stops a recurring instruction for good: no successor appears once its deadline passes", async () => {
    const { faux, session, deliver, ask, results, live, setClock } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:oven" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Stopped the daily check.")]),
      // The chain is closed: the successor the instructions say to schedule finds no source.
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Check the oven",
            sourceScheduleId: "schedule:oven",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("It cannot be rescheduled from a cancelled instruction.")]),
    ]);
    try {
      await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW + 60_000,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Vienna" },
      });

      await ask("Stop the daily oven check.");
      expect((await results()).at(-1)).toEqual({
        isError: false,
        text: 'Cancelled "schedule:oven". It will not run again.',
      });

      await ask("Schedule its next occurrence.");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect((await results()).at(-1)?.text).toContain(
        "sourceScheduleId does not identify an active scheduled delivery",
      );

      // Its deadline passes with nothing left to wake: no delivery runs, and no successor follows.
      setClock(NOW + 120_000);
      session.resume();
      await session.commit(async () => undefined, context);
      expect(await live()).toEqual([]);
      expect(session.wake().at).toBeUndefined();
      expect(await session.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await session.close(context);
    }
  });

  it("stops the chain of an instruction being delivered now, and refuses to change it mid-delivery", async () => {
    const { faux, session, deliver, ask, results, answers, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("cancel_schedule", { id: "schedule:oven" }, { id: "stop" }),
          fauxToolCall(
            "change_schedule",
            { id: "schedule:oven", delaySeconds: 600 },
            { id: "move" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // The current run may finish: it answers, and the cancelled instruction leaves no successor behind.
      fauxAssistantMessage([fauxText("Stopped the daily check.")]),
    ]);
    try {
      const delivery = await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "Europe/Vienna" },
      });
      await session.waitForTask(delivery, context);

      const duringDelivery = (await results()).slice(-2);
      expect(duringDelivery).toContainEqual({
        isError: false,
        text: 'Cancelled "schedule:oven". The delivery running now may finish, and nothing follows it.',
      });
      expect(
        duringDelivery.some(
          (each) => each.isError && each.text.includes("is being delivered right now"),
        ),
      ).toBe(true);
      expect(await answers()).toContain("Stopped the daily check.");
      expect(await live()).toEqual([]);
      expect(await session.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await session.close(context);
    }
  });

  it("stopping a delivery selected before its deadline also stops the successor it later arms", async () => {
    const { faux, session, main, deliver, answers, live, setClock } = await openScheduleTools();
    const routine = "schedule:oven";
    try {
      const delivery = await deliver({
        id: routine,
        instruction: "Check the oven",
        runAt: NOW + 60_000,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await drain(session);
      const [selected] = await main.commit((tx) => liveDeliveries(tx, main.id), context);
      if (selected === undefined) throw new Error("There is no scheduled delivery to select");
      faux.setResponses([
        async () => {
          await stopDuplicateDelivery(session, selected.instruction, context);
          return fauxAssistantMessage([fauxText("The oven is off.")]);
        },
      ]);

      setClock(NOW + 60_000);
      session.resume();
      await session.waitForTask(delivery, context);
      await drain(session);

      expect(await answers()).toContain("The oven is off.");
      expect(await live()).toEqual([]);
    } finally {
      await session.close(context);
    }
  });

  it("stops a selected branch across finished handoffs and keeps a replacement of the same routine", async () => {
    const { faux, session, main, deliver, live, setClock } = await openScheduleTools();
    const original = {
      id: "schedule:original",
      instruction: "Check the oven",
      conversationId: main.id,
      runAt: NOW + 60_000,
      recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" } as const,
    };
    const replacement = {
      ...original,
      id: "schedule:replacement",
      routine: original.id,
      runAt: NOW + 8 * 60 * 60_000,
    };
    faux.setResponses([
      fauxAssistantMessage([fauxText("First check finished.")]),
      fauxAssistantMessage([fauxText("Second check finished.")]),
    ]);
    try {
      await deliver(original);
      await deliver(replacement);
      await drain(session);
      for (const at of [original.runAt, original.runAt + 2 * 60 * 60_000]) {
        setClock(at);
        session.resume();
        await drain(session);
      }
      const before = await live();
      expect(before).toHaveLength(2);
      expect(before.map(({ input }) => (input as ScheduledInstruction).id)).not.toContain(
        original.id,
      );
      await stopDuplicateDelivery(session, original, context);
      await drain(session);
      expect((await live()).map(({ input }) => input)).toEqual([replacement]);
    } finally {
      await session.close(context);
    }
  });

  it("cancelling a listed successor leaves the current run free to finish without restoring history", async () => {
    const { faux, session, main, deliver, results, answers, live } = await openScheduleTools();
    const routine = "schedule:oven";
    faux.setResponses([
      async () => {
        const successor = (await main.commit((tx) => liveDeliveries(tx, main.id), context)).find(
          ({ instruction }) => instruction.from === routine,
        );
        if (successor === undefined) throw new Error("The current run armed no successor");
        return fauxAssistantMessage(
          [fauxToolCall("cancel_schedule", { id: successor.instruction.id })],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Restart the cancelled check",
            delaySeconds: 120,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("The oven is off.")]),
    ]);
    try {
      const delivery = await deliver({
        id: routine,
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await session.waitForTask(delivery, context);
      await drain(session);

      expect(await results()).toEqual([
        expect.objectContaining({ isError: false }),
        expect.objectContaining({ isError: true }),
      ]);
      expect(await answers()).toContain("The oven is off.");
      expect(await live()).toEqual([]);
      expect(await session.snapshot(RoutineRuns, main.id, routine, context)).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it("a cancelled routine can still finish silently", async () => {
    const { faux, session, main, deliver, results, answers, live } = await openScheduleTools();
    const routine = "schedule:quiet";
    faux.setResponses([
      async () => {
        await cancelInstruction(session, { routineId: routine }, context);
        return fauxAssistantMessage([fauxToolCall("nothing_to_report", {})], {
          stopReason: "toolUse",
        });
      },
      fauxAssistantMessage([fauxText("The cancelled check should have stayed quiet.")]),
    ]);
    try {
      const delivery = await deliver({
        id: routine,
        instruction: "Check the oven without reporting if it is off.",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await session.waitForTask(delivery, context);
      expect(await results()).toEqual([expect.objectContaining({ isError: false })]);
      expect(await answers()).toEqual([]);
      expect(await live()).toEqual([]);
      expect(await session.snapshot(RoutineRuns, main.id, routine, context)).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it("a person's turn can cancel a queued routine and schedule its replacement", async () => {
    const { faux, session, main, deliver, ask, results, live, setClock } =
      await openScheduleTools();
    const original = "schedule:oven";
    const due = NOW + 60_000;
    const queued = Promise.withResolvers<void>();
    const watching = session.observeCommits({
      advance: ({ changes }) => {
        if (
          changes.some(
            (change) =>
              change.type === "submission" &&
              change.value.status === "queued" &&
              change.value.requestId === original,
          )
        )
          queued.resolve();
      },
      end: () => {},
    });
    faux.setResponses([
      async () => {
        setClock(due);
        session.resume();
        await queued.promise;
        const successor = (await main.commit((tx) => liveDeliveries(tx, main.id), context)).find(
          ({ instruction }) => instruction.from === original,
        );
        if (successor === undefined) throw new Error("The routine did not arm its successor");
        return fauxAssistantMessage(
          [fauxToolCall("cancel_schedule", { id: successor.instruction.id })],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage(
        [fauxToolCall("schedule", { instruction: "Check the new oven", delaySeconds: 3600 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Replaced the reminder.")]),
      fauxAssistantMessage([fauxText("The earlier run finished.")]),
    ]);
    try {
      const delivery = await deliver({
        id: original,
        instruction: "Check the oven",
        runAt: due,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await drain(session);
      await ask("Replace the daily oven check with a one-time reminder.");
      await session.waitForTask(delivery, context);
      expect(await results()).toEqual([
        expect.objectContaining({ isError: false }),
        expect.objectContaining({ isError: false }),
      ]);
      expect(
        (await live()).map(({ input }) => (input as ScheduledInstruction).instruction),
      ).toEqual(["Check the new oven"]);
    } finally {
      watching.detach();
      await session.close(context);
    }
  });

  it("deleting a routine drops the successor and keeps its history gone after the current run finishes", async () => {
    const { faux, session, main, deliver, answers, live } = await openScheduleTools();
    const routine = "schedule:oven";
    const history = () => session.snapshot(RoutineRuns, main.id, routine, context);
    let whenCancelled;
    faux.setResponses([
      async () => {
        const deliveries = (await live()).length;
        const before = await history();
        const cancelled = await cancelInstruction(session, { routineId: routine }, context);
        const test = await session.commit((tx) => testInstruction(tx, routine, NOW), context);
        whenCancelled = {
          deliveries,
          before,
          cancelled: cancelled.kind,
          after: await history(),
          test,
        };
        // The person can send the cancellation again while the current run still finishes.
        await cancelInstruction(session, { routineId: routine }, context);
        return fauxAssistantMessage([fauxText("The oven is off.")]);
      },
    ]);
    try {
      const delivery = await deliver({
        id: routine,
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await session.waitForTask(delivery, context);
      await drain(session);

      expect(whenCancelled).toEqual({
        deliveries: 2,
        before: { runs: [expect.objectContaining({ id: routine, outcome: "running" })] },
        cancelled: "cancelled",
        after: undefined,
        test: "missing",
      });
      expect(await answers()).toContain("The oven is off.");
      expect(await live()).toEqual([]);
      expect(await history()).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it.each([true, false])(
    "cancels a due routine before delivery starts (gate blocked=%s)",
    async (blocked) => {
      const routine = "schedule:oven";
      let cancellation: ReturnType<typeof cancelInstruction> | undefined;
      const { session, deliver, live, main, answers } = await openScheduleTools(() => {
        cancellation ??= cancelInstruction(session, { routineId: routine }, context);
        return blocked ? { until: NOW + DAY_MS } : undefined;
      });
      try {
        await deliver({
          id: routine,
          instruction: "Check the oven",
          runAt: NOW - 1,
          recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
        });
        await drain(session);
        expect(await cancellation).toMatchObject({ kind: "cancelled" });
        await drain(session);

        expect(await live()).toEqual([]);
        expect(await answers()).toEqual([]);
        expect(await session.snapshot(RoutineRuns, main.id, routine, context)).toBeUndefined();
      } finally {
        await session.close(context);
      }
    },
  );

  it("pauses a due routine before delivery starts", async () => {
    const routine = "schedule:oven";
    let pause: Promise<Awaited<ReturnType<typeof pauseInstruction>>> | undefined;
    const { session, deliver, live, main, answers } = await openScheduleTools(() => {
      pause ??= session.commit((tx) => pauseInstruction(tx, { routineId: routine }), context);
      return undefined;
    });
    try {
      await deliver({
        id: routine,
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await drain(session);
      expect(await pause).toMatchObject({ kind: "paused", instruction: { id: routine } });
      expect(await live()).toEqual([]);
      expect(await answers()).toEqual([]);
      expect(await session.snapshot(RoutineRuns, main.id, routine, context)).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it("replaces a recurring delivery whose old deadline arrives as the change is published", async () => {
    const { faux, session, deliver, ask, results, live, setClock } = await openScheduleTools();
    const original = "schedule:oven";
    const due = NOW + 60_000;
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("change_schedule", { id: original, delaySeconds: 3600 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Moved the oven check.")]),
      fauxAssistantMessage([fauxText("The old oven check fired.")]),
    ]);
    const publication = session.observeCommits({
      advance: ({ changes }) => {
        if (
          !changes.some((change) => {
            if (
              change.type !== "task" ||
              change.value.kind !== DeliverScheduledInstruction.definition.name
            )
              return false;
            const input = change.value.input as ScheduledInstruction;
            return input.routine === original && input.runAt === NOW + 3_600_000;
          })
        )
          return;
        setClock(due);
        queueMicrotask(() => session.resume());
      },
      end: () => {},
    });
    try {
      await deliver({
        id: original,
        instruction: "Check the oven.",
        runAt: due,
        recurrence: { cadence: { unit: "hour", interval: 2 }, timezone: "UTC" },
      });
      await drain(session);
      await ask("Move the oven check back by an hour.");
      await drain(session);

      expect((await results()).at(-1)).toMatchObject({ isError: false });
      expect((await live()).map(({ input }) => (input as ScheduledInstruction).runAt)).toEqual([
        NOW + 3_600_000,
      ]);
    } finally {
      publication.detach();
      await session.close(context);
    }
  });

  it("moves a deadline without losing the instruction, and refuses a past deadline and an id that changed", async () => {
    const { faux, session, deliver, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { id: "schedule:oven", at: "2025-12-31T23:00:00+00:00" },
            { id: "past" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("That is in the past.")]),
      fauxAssistantMessage(
        [fauxToolCall("change_schedule", { id: "schedule:oven", delaySeconds: 600 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Moved it to 00:10.")]),
      fauxAssistantMessage(
        [fauxToolCall("change_schedule", { id: "schedule:oven", delaySeconds: 600 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("That id is gone.")]),
    ]);
    try {
      await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW + 3_600_000,
      });

      // A deadline in the past is refused, and nothing moves.
      await ask("Move it into the past.");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect((await results()).at(-1)?.text).toContain("must be in the future");
      expect((await live())[0]?.input).toEqual(expect.objectContaining({ runAt: NOW + 3_600_000 }));

      await ask("Make it ten minutes from now instead of an hour.");
      const moved = (await results()).at(-1);
      expect(moved?.isError).toBe(false);
      expect(moved?.text).toMatch(
        /^Changed\. schedule:\d+: "Check the oven" — once, in 10 minutes, on 2026-01-01 at 00:10 UTC\./,
      );
      const [only] = await live();
      expect(only?.input).toEqual(
        expect.objectContaining({
          instruction: "Check the oven",
          runAt: NOW + 600_000,
        }),
      );

      // The instruction runs under the id the change reported, and the old id names nothing.
      await ask("Move it again by the old id.");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect((await results()).at(-1)?.text).toContain(
        '"schedule:oven" names no scheduled instruction in this conversation',
      );
      expect(await live()).toHaveLength(1);
      expect((await live())[0]?.input).toEqual(expect.objectContaining({ runAt: NOW + 600_000 }));
    } finally {
      await session.close(context);
    }
  });

  it("changes a recurrence and keeps its deadline, its instruction and its exact timezone", async () => {
    const { faux, session, deliver, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("change_schedule", {
            id: "schedule:oven",
            recurrence: { cadence: { unit: "week", interval: 2 }, timezone: "Europe/Vienna" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Now every two weeks.")]),
    ]);
    try {
      await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW + 60_000,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Vienna" },
      });

      await ask("Make it every two weeks instead of daily.");
      expect((await results()).at(-1)?.isError).toBe(false);
      expect((await results()).at(-1)?.text).toContain(
        '"Check the oven" — every 2 weeks, in 1 minute',
      );
      const [only] = await live();
      expect(only?.input).toEqual(
        expect.objectContaining({
          instruction: "Check the oven",
          runAt: NOW + 60_000,
          recurrence: { cadence: { unit: "week", interval: 2 }, timezone: "Europe/Vienna" },
        }),
      );

      // A change of deadline alone keeps that recurrence and its timezone exactly.
      const { id: changedId } = (await live())[0]?.input as { id: string };
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("change_schedule", { id: changedId, delaySeconds: 1_800 })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Half an hour later.")]),
      ]);
      await ask("Move it half an hour later.");
      expect((await results()).at(-1)?.isError).toBe(false);
      expect((await live())[0]?.input).toEqual(
        expect.objectContaining({
          instruction: "Check the oven",
          runAt: NOW + 1_800_000,
          recurrence: { cadence: { unit: "week", interval: 2 }, timezone: "Europe/Vienna" },
        }),
      );
    } finally {
      await session.close(context);
    }
  });
});

describe("routines: limits, pause and resume, and the run history", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const kind = DeliverScheduledInstruction.definition.name;

  /** Every delivery task the session holds, ended ones included, as the run history reads them on open. */
  const allDeliveries = (session: Harness) =>
    session.commit(async (tx) => (await tx.scanTasks({ kind }, 200)).items, context);

  it("refuses a recurrence tighter than five minutes and keeps one of five", async () => {
    const { faux, session, ask, results, live } = await openScheduleTools();
    const every = (interval: number) =>
      fauxToolCall("schedule", {
        instruction: "Check the queue",
        delaySeconds: 600,
        recurrence: { cadence: { unit: "minute", interval }, timezone: "UTC" },
      });
    faux.setResponses([
      fauxAssistantMessage([every(1)], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("That is too often.")]),
      fauxAssistantMessage([every(5)], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Every five minutes, then.")]),
    ]);
    try {
      await ask("Check the queue every minute");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect(await live()).toEqual([]);

      await ask("Every five minutes then");
      expect((await results()).at(-1)?.isError).toBe(false);
      expect((await live()).map((task) => (task.input as ScheduledInstruction).recurrence)).toEqual(
        [{ cadence: { unit: "minute", interval: 5 }, timezone: "UTC" }],
      );
    } finally {
      await session.close(context);
    }
  });

  it("holds at most fifty instructions per conversation, paused ones included, and counts each conversation alone", async () => {
    const { faux, session, main, deliver, ask, results, live } = await openScheduleTools();
    const scheduleOne = (id: string) =>
      fauxAssistantMessage(
        [fauxToolCall("schedule", { instruction: `Reminder ${id}`, delaySeconds: 3600 }, { id })],
        { stopReason: "toolUse" },
      );
    faux.setResponses([
      scheduleOne("fiftieth"),
      fauxAssistantMessage([fauxText("Scheduled.")]),
      fauxAssistantMessage([fauxToolCall("pause_schedule", { id: "schedule:0" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Paused.")]),
      scheduleOne("fifty-first"),
      fauxAssistantMessage([fauxText("Too many.")]),
      fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:0" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Cancelled.")]),
      scheduleOne("after-cancel"),
      fauxAssistantMessage([fauxText("Scheduled.")]),
    ]);
    try {
      // Another bot's instructions are its own: fifty of them leave this conversation's room untouched.
      const other = await session.createConversation({ ownership: { kind: "ownerless" } }, context);
      for (let index = 0; index < 50; index++) {
        await other.commit(
          (tx) =>
            tx.createTask(
              DeliverScheduledInstruction,
              {
                id: `schedule:other-${index}`,
                conversationId: other.id,
                instruction: `Other ${index}`,
                runAt: NOW + DAY,
              },
              { ownership: { kind: "conversation" }, background: true },
            ),
          context,
        );
      }
      for (let index = 0; index < 49; index++) {
        await deliver({ id: `schedule:${index}`, instruction: `Mine ${index}`, runAt: NOW + DAY });
      }

      await ask("Remind me in an hour");
      expect((await results()).at(-1)?.isError).toBe(false);

      // A paused instruction still holds its place.
      await ask("Pause the first one");
      expect((await results()).at(-1)?.isError).toBe(false);
      await ask("And one more reminder");
      const refused = (await results()).at(-1)!;
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("50");
      const mine = (await live()).filter(
        (task) => (task.input as ScheduledInstruction).conversationId === main.id,
      );
      expect(mine).toHaveLength(50);

      await ask("Cancel the paused one");
      expect(await session.snapshot(PausedSchedules, context)).toEqual({ paused: [] });
      await ask("Now the reminder");
      expect((await results()).at(-1)?.isError).toBe(false);
    } finally {
      await session.close(context);
    }
  });

  it("pauses a recurring instruction so its deadline passes with no run and no successor, and resumes it at its next occurrence under the same id", async () => {
    const { faux, session, main, deliver, ask, results, answers, live, setClock } =
      await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("pause_schedule", { id: "schedule:oven" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Paused.")]),
      fauxAssistantMessage([fauxToolCall("list_schedules", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("It is paused.")]),
      fauxAssistantMessage([fauxToolCall("resume_schedule", { id: "schedule:oven" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Resumed.")]),
      // The resumed instruction's own run, at its next occurrence.
      fauxAssistantMessage([fauxText("The oven is off.")]),
    ]);
    try {
      const oven = await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW + 60_000,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });

      await ask("Pause the oven check");
      expect((await results()).at(-1)).toEqual({
        isError: false,
        text: 'Paused "schedule:oven". It does not run until resumed.',
      });

      // Its deadline passes while paused: the delivery ends without running and arms nothing.
      setClock(NOW + 120_000);
      session.resume();
      await session.waitForTask(oven, context);
      await drain(session);
      expect(await live()).toEqual([]);
      expect(await answers()).toEqual(["Paused."]);
      expect(await session.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      // The paused delivery never ran, so its routine has no run yet.
      expect(
        await session.snapshot(RoutineRuns, main.id, "schedule:oven", context),
      ).toBeUndefined();

      await ask("What is scheduled?");
      expect((await results()).at(-1)?.text).toContain(
        '- schedule:oven: "Check the oven" — every day, paused.',
      );

      await ask("Resume it");
      expect((await results()).at(-1)?.isError).toBe(false);
      const [resumed] = await live();
      // The same id, at the first occurrence after now: the one it missed while paused is skipped.
      expect(resumed?.input).toMatchObject({ id: "schedule:oven", runAt: NOW + 60_000 + DAY });
      expect(await session.snapshot(PausedSchedules, context)).toEqual({ paused: [] });

      setClock(NOW + 120_000 + DAY);
      session.resume();
      await session.waitForTask(resumed!.id, context);
      await drain(session);
      expect((await answers()).at(-1)).toBe("The oven is off.");
      expect(await session.snapshot(RoutineRuns, main.id, "schedule:oven", context)).toEqual({
        // When the run ended, on the session's clock.
        runs: [{ id: "schedule:oven", at: NOW + 120_000 + DAY, outcome: "succeeded" }],
      });
    } finally {
      await session.close(context);
    }
  });

  it("pauses the next occurrence of a recurring instruction that is running now, and resumes a one-off whose time passed at once", async () => {
    const { faux, session, main, deliver, ask, results, answers, live, setClock } =
      await openScheduleTools();
    faux.setResponses([
      // The routine's own run pauses itself: the run goes on, and the occurrence it armed waits paused.
      fauxAssistantMessage([fauxToolCall("pause_schedule", { id: "schedule:oven" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Pausing after this check.")]),
      fauxAssistantMessage([fauxToolCall("pause_schedule", { id: "schedule:water" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Paused the plants.")]),
      fauxAssistantMessage([fauxToolCall("resume_schedule", { id: "schedule:water" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Resumed.")]),
      fauxAssistantMessage([fauxText("Water the plants now.")]),
    ]);
    try {
      const oven = await deliver({
        id: "schedule:oven",
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      await session.waitForTask(oven, context);
      const paused = (await session.snapshot(PausedSchedules, context))?.paused ?? [];
      expect(paused).toHaveLength(1);
      expect(paused[0]).toMatchObject({ from: "schedule:oven", runAt: NOW - 1 + DAY });
      expect((await results()).at(-1)?.text).toBe(
        `Paused ${JSON.stringify(paused[0]!.id)}. It does not run until resumed.`,
      );

      const water = await deliver({
        id: "schedule:water",
        instruction: "Water the plants",
        runAt: NOW + 60_000,
      });
      await ask("Pause the plants");
      setClock(NOW + 120_000);
      session.resume();
      await session.waitForTask(water, context);
      expect((await answers()).at(-1)).toBe("Paused the plants.");

      await ask("Resume the plants");
      // Its time passed while paused, so it runs at once.
      await drain(session);
      expect((await answers()).at(-1)).toBe("Water the plants now.");
      expect(
        (await live()).filter(
          (task) =>
            (task.input as ScheduledInstruction).conversationId === main.id &&
            (task.input as ScheduledInstruction).id === "schedule:water",
        ),
      ).toEqual([]);
    } finally {
      await session.close(context);
    }
  });

  it("records each run's outcome: an answered instruction succeeded, one whose run failed says why", async () => {
    const { faux, session, main, deliver } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage([fauxText("The oven is off.")]),
      // An error the engine does not retry: the run fails, and its input is left unanswered.
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "400 The request was invalid",
      }),
    ]);
    const daily = { cadence: { unit: "day" as const, interval: 1 }, timezone: "UTC" };
    try {
      const good = await deliver({
        id: "schedule:good",
        instruction: "Check the oven",
        runAt: NOW,
        recurrence: daily,
      });
      await session.waitForTask(good, context);
      const bad = await deliver({
        id: "schedule:bad",
        instruction: "Check the door",
        runAt: NOW,
        recurrence: daily,
      });
      await session.waitForTask(bad, context);
      // A one-off is no routine to look back at: it keeps no history.
      const once = await deliver({ id: "schedule:once", instruction: "Say hi", runAt: NOW });
      await session.waitForTask(once, context);

      expect(await session.snapshot(RoutineRuns, main.id, "schedule:good", context)).toEqual({
        runs: [{ id: "schedule:good", at: NOW, outcome: "succeeded" }],
      });
      expect(await session.snapshot(RoutineRuns, main.id, "schedule:bad", context)).toEqual({
        runs: [
          { id: "schedule:bad", at: NOW, outcome: "failed", reason: "400 The request was invalid" },
        ],
      });
      expect(
        await session.snapshot(RoutineRuns, main.id, "schedule:once", context),
      ).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it("keeps a routine's twenty latest runs under one stable id across its occurrences, a change and a resume, until a cancel drops them", async () => {
    const { faux, session, main, deliver, ask, results, live, setClock } =
      await openScheduleTools();
    const runs = 22;
    faux.setResponses([
      ...Array.from({ length: runs }, (_, index) =>
        fauxAssistantMessage([fauxText(`Run ${index}`)]),
      ),
    ]);
    const history = async () =>
      (await session.snapshot(RoutineRuns, main.id, "schedule:plants", context))?.runs;
    /** The routine's one occurrence waiting for its time. */
    const waiting = async () => {
      const found = (await live()).filter(
        (task) => routineOf(task.input as ScheduledInstruction) === "schedule:plants",
      );
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    try {
      await deliver({
        id: "schedule:plants",
        instruction: "Water the plants",
        runAt: NOW,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      const seen = new Set<string>();
      for (let index = 0; index < runs; index++) {
        const next = await waiting();
        const input = next.input as ScheduledInstruction;
        seen.add(input.id);
        setClock(input.runAt);
        session.resume();
        await session.waitForTask(next.id, context);
        await drain(session);
      }
      // Every occurrence had an id of its own; the routine's history is under the first one's.
      expect(seen.size).toBe(runs);
      const kept = (await history())!;
      expect(kept).toHaveLength(20);
      expect(kept.every(({ outcome }) => outcome === "succeeded")).toBe(true);
      // Newest first, the oldest two dropped.
      expect(kept.map(({ at }) => at)).toEqual(
        Array.from({ length: 20 }, (_, index) => NOW + (runs - 1 - index) * DAY),
      );

      // A change gives the occurrence a new id and keeps the routine's.
      const before = (await waiting()).input as ScheduledInstruction;
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("change_schedule", { id: before.id, delaySeconds: 3600 })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Moved.")]),
        fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: "schedule:plants" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("No such id.")]),
      ]);
      await ask("Water them an hour from now instead");
      expect((await results()).at(-1)?.isError).toBe(false);
      await drain(session);
      const changed = (await waiting()).input as ScheduledInstruction;
      expect(changed.id).not.toBe(before.id);
      expect(changed.routine).toBe("schedule:plants");
      expect(await history()).toHaveLength(20);

      // The routine's own id names no occurrence now, so a cancel by it finds nothing and drops nothing.
      await ask("Cancel schedule:plants");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect(await history()).toHaveLength(20);

      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("cancel_schedule", { id: changed.id })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("Cancelled.")]),
      ]);
      await ask("Cancel the plants");
      expect((await results()).at(-1)?.isError).toBe(false);
      await drain(session);
      expect(await history()).toBeUndefined();
    } finally {
      await session.close(context);
    }
  });

  it("lists a paused instruction once, as paused, and each row with its own routine's runs", () => {
    const list = new ScheduledList();
    const daily = { cadence: { unit: "day" as const, interval: 1 }, timezone: "UTC" };
    list.track({
      kind,
      input: { id: "schedule:a", instruction: "Check the oven", runAt: NOW + 1_000 },
      state: { status: "sleeping", checkpoint: { phase: "mark" } },
    });
    // A later occurrence of a routine: its own id, its routine's stable one.
    list.track({
      kind,
      input: {
        id: "schedule:b-3",
        instruction: "Water the plants",
        runAt: NOW + 2_000,
        recurrence: daily,
        routine: "schedule:b",
      },
      state: { status: "sleeping", checkpoint: { phase: "mark" } },
    });
    expect(
      list.pause([
        {
          id: "schedule:a",
          conversationId: 0 as never,
          instruction: "Check the oven",
          runAt: NOW + 1_000,
        },
      ]),
    ).toBe(true);
    const ran = { id: "schedule:b-2", at: NOW, outcome: "succeeded" } as const;
    expect(list.runs("schedule:b", [ran])).toBe(true);
    expect(list.runs("schedule:b", [ran])).toBe(false);
    expect(list.list()).toEqual([
      {
        id: "schedule:a",
        title: "Check the oven",
        // The paused instruction's own record: the bot it runs in, and its words.
        conversationId: 0,
        instruction: "Check the oven",
        nextAt: NOW + 1_000,
        paused: true,
        routine: "schedule:a",
      },
      {
        id: "schedule:b-3",
        title: "Water the plants",
        instruction: "Water the plants",
        nextAt: NOW + 2_000,
        every: "day",
        routine: "schedule:b",
        runs: [ran],
      },
    ]);
    expect(list.pause([])).toBe(true);
    expect(list.list()[0]).toEqual({
      id: "schedule:a",
      title: "Check the oven",
      instruction: "Check the oven",
      nextAt: NOW + 1_000,
      routine: "schedule:a",
    });
    // A retired history leaves the row with no runs.
    expect(list.runs("schedule:b", [])).toBe(true);
    expect(list.list()[1]?.runs).toBeUndefined();
  });
});

describe("routines while the workspace may not spend", () => {
  const HOUR_MS = 60 * 60 * 1000;
  const HOURLY: ScheduleRecurrence = { cadence: { unit: "hour", interval: 1 }, timezone: "UTC" };

  /**
   * The agent as a session composes it, whose day and week have spent $30 already, on a clock the test moves; one
   * answer is scripted, so a second run would fail for want of one.
   */
  const openPausedWorkspace = async () => {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText("The oven is cold.")])]);
    const models = createModels();
    models.setProvider(faux.provider);
    let clock = NOW;
    const agent = createAgent({
      mainModel: { provider: "faux", modelId: "faux-1" },
      spend: {
        // 2026-01-01 is a Thursday; its week began on Monday 2025-12-29.
        state: { day: "2026-01-01", usd: 30, week: "2025-12-29", weekUsd: 30 },
        save: () => undefined,
        say: () => undefined,
      },
      spendClock: () => clock,
    });
    const harness = await Harness.open(
      new MemoryStorage(),
      { ...agent.options, models, now: () => clock },
      context,
    );
    const root = await harness.root(context);
    await root.configure({ model: { provider: "faux", modelId: "faux-1" }, tools: [] }, context);
    await root.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:oven",
            conversationId: root.id,
            instruction: "Check the oven",
            runAt: NOW - 1,
            recurrence: HOURLY,
          },
          { ownership: { kind: "conversation" }, background: true },
        ),
      context,
    );
    /** Moves the clock and wakes the session, as the host's alarm would, and lets everything due run. */
    const advance = async (ms: number) => {
      clock += ms;
      harness.resume();
      await drain(harness);
    };
    const answers = async () =>
      (await root.context(context)).messages.filter(({ role }) => role === "assistant").length;
    const deliveries = async () =>
      (await harness.inspect(context)).tasks.filter(
        ({ record }) => record.kind === DeliverScheduledInstruction.definition.name,
      );
    return { agent, harness, advance, answers, deliveries, now: () => clock };
  };

  /**
   * What a due occurrence does while the pause holds, through hours of missed occurrences, and once `lift` ends it:
   * the answers the conversation got at each point, and the deliveries that wait.
   */
  const throughPause = async (
    world: Awaited<ReturnType<typeof openPausedWorkspace>>,
    lift: () => Promise<void>,
  ) => {
    await drain(world.harness);
    const atFirst = {
      answers: await world.answers(),
      waiting: (await world.deliveries()).map(({ state }) => state.kind),
    };
    // Hours pass while the pause holds: the occurrence keeps waiting, and no tick adds a run of its own.
    await world.advance(3 * HOUR_MS);
    const hoursLater = {
      answers: await world.answers(),
      waiting: (await world.deliveries()).map(
        ({ record }) => (record.input as ScheduledInstruction).id,
      ),
    };
    await lift();
    const next = (await world.deliveries()).map(
      ({ record }) => record.input as ScheduledInstruction,
    );
    return {
      atFirst,
      hoursLater,
      lifted: {
        answers: await world.answers(),
        // One next occurrence, due after the run rather than at each hour it missed.
        next: next.map(({ from, runAt }) => ({ from, dueLater: runAt > world.now() })),
      },
    };
  };

  /** What {@link throughPause} finds when the routine waits and then runs once. */
  const waitedThenRanOnce = {
    atFirst: { answers: 0, waiting: ["sleeping"] },
    hoursLater: { answers: 0, waiting: ["schedule:oven"] },
    lifted: { answers: 1, next: [{ from: "schedule:oven", dueLater: true }] },
  };

  it("waits while the weekly pool is used up, and runs once when a person raises it", async () => {
    const world = await openPausedWorkspace();
    try {
      world.agent.spend.pool(20);
      expect(
        await throughPause(world, async () => {
          world.agent.spend.pool(50);
          // The waiting occurrence looks again within MUTE_CHECK_MS, not at Monday's reset.
          await world.advance(MUTE_CHECK_MS);
        }),
      ).toEqual(waitedThenRanOnce);
    } finally {
      await world.harness.close(context);
    }
  });

  it("waits while the day's ceiling is reached, and runs once when the day turns", async () => {
    const world = await openPausedWorkspace();
    try {
      world.agent.spend.configure({ maxDailySpend: 10 } as never);
      // Midnight is 24 hours after NOW; the pause holds until then.
      expect(await throughPause(world, () => world.advance(21 * HOUR_MS))).toEqual(
        waitedThenRanOnce,
      );
    } finally {
      await world.harness.close(context);
    }
  });
});

/**
 * Routines on chosen days of the week, as Grok Bot's "every weekday at 8:00 AM"
 * (https://docs.x.ai/grok-bot/skills-routines-and-automations.md#create-a-routine): each run is on a listed day, at the
 * same local wall-clock time in the routine's timezone, and a new routine waits for its next such time.
 */
describe("routines on chosen days of the week", () => {
  const WEEKDAYS_ONLY: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];
  const weekdays = (timezone: string): ScheduleRecurrence => ({
    cadence: { unit: "day", interval: 1 },
    timezone,
    days: WEEKDAYS_ONLY,
  });
  const at = (iso: string) => Date.parse(iso);
  const iso = (epoch: number) => new Date(epoch).toISOString();
  const kind = DeliverScheduledInstruction.definition.name;

  /** The day of the week and the wall-clock time of an instant in a timezone, read by Intl alone. */
  const wallClock = (epoch: number, timeZone: string) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(epoch)
        .map(({ type, value }) => [type, value]),
    );
    return {
      day: parts.weekday!.toLowerCase() as Weekday,
      time: `${parts.hour}:${parts.minute}`,
    };
  };

  it("runs a weekday routine made on Friday at 08:00 Lisbon next on Monday at 08:00, then each weekday", async () => {
    const { faux, session, deliver, ask, results, live, setClock } = await openScheduleTools();
    faux.setResponses([
      // Asked on Friday at 08:00 for every weekday at 8:00, the model names tomorrow's 8:00, a Saturday.
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Post the customer-risk watch list",
            at: "2026-11-21T08:00:00+00:00",
            recurrence: weekdays("Europe/Lisbon"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Every weekday at 8:00.")]),
      // Monday's run, and Friday's.
      fauxAssistantMessage([fauxText("Watch list posted.")]),
      fauxAssistantMessage([fauxText("Watch list posted.")]),
    ]);
    try {
      setClock(at("2026-11-20T08:00:00Z"));
      await ask("Every weekday at 8:00 AM, post the customer-risk watch list.");
      expect((await results()).at(-1)?.isError).toBe(false);
      const [first] = await live();
      // Saturday and Sunday are passed over: the first run is Monday at 08:00 in Lisbon (UTC+0 in November).
      expect(first?.input).toMatchObject({
        runAt: at("2026-11-23T08:00:00Z"),
        // It keeps the local time asked for, so every run is at 08:00 whatever a daylight-saving change does.
        recurrence: { ...weekdays("Europe/Lisbon"), time: "08:00" },
      });

      // Monday's run arms Tuesday's.
      setClock(at("2026-11-23T08:00:00Z"));
      session.resume();
      await session.waitForTask(first!.id, context);
      await drain(session);
      const [tuesday] = await live();
      expect(iso((tuesday?.input as ScheduledInstruction).runAt)).toBe("2026-11-24T08:00:00.000Z");

      // A Friday run arms Monday's, with no run on the weekend.
      const friday = await deliver({
        id: "schedule:friday",
        instruction: "Post the customer-risk watch list",
        runAt: at("2026-11-27T08:00:00Z"),
        recurrence: weekdays("Europe/Lisbon"),
      });
      setClock(at("2026-11-27T08:00:00Z"));
      session.resume();
      await session.waitForTask(friday, context);
      await drain(session);
      const next = (await live()).find(
        ({ input }) => (input as ScheduledInstruction).from === "schedule:friday",
      );
      expect(iso((next?.input as ScheduledInstruction).runAt)).toBe("2026-11-30T08:00:00.000Z");
    } finally {
      await session.close(context);
    }
  });

  it("keeps 08:00 local across both daylight-saving changes", () => {
    // Lisbon leaves summer time (UTC+1) on Sunday 25 October 2026 and enters it on Sunday 29 March 2026.
    expect(
      iso(
        nextRecurrenceRunAt(
          at("2026-10-23T07:00:00Z"),
          weekdays("Europe/Lisbon"),
          at("2026-10-23T07:00:00Z"),
        ),
      ),
    ).toBe("2026-10-26T08:00:00.000Z");
    expect(
      iso(
        nextRecurrenceRunAt(
          at("2026-03-27T08:00:00Z"),
          weekdays("Europe/Lisbon"),
          at("2026-03-27T08:00:00Z"),
        ),
      ),
    ).toBe("2026-03-30T07:00:00.000Z");
    // New York, a week apart from Europe: 08:00 EDT on Friday 6 March, 08:00 EDT on Monday 9 March.
    expect(
      iso(
        nextRecurrenceRunAt(
          at("2026-03-06T13:00:00Z"),
          weekdays("America/New_York"),
          at("2026-03-06T13:00:00Z"),
        ),
      ),
    ).toBe("2026-03-09T12:00:00.000Z");
  });

  it("returns to its own local time after a daylight-saving gap moved one run", () => {
    // New York skips 02:00-03:00 on Sunday 14 March 2027: a Sunday routine at 02:30 runs at 03:30 EDT that day, and
    // at 02:30 again the Sunday after.
    const sunday: ScheduleRecurrence = {
      cadence: { unit: "day", interval: 1 },
      timezone: "America/New_York",
      days: ["sun"],
      time: "02:30",
    };
    const gap = nextRecurrenceRunAt(at("2027-03-07T07:30:00Z"), sunday, at("2027-03-07T07:30:00Z"));
    expect(iso(gap)).toBe("2027-03-14T07:30:00.000Z");
    expect(iso(nextRecurrenceRunAt(gap, sunday, gap))).toBe("2027-03-21T06:30:00.000Z");
    // Catching up across the gap lands on the requested time too.
    expect(
      iso(nextRecurrenceRunAt(at("2027-03-07T07:30:00Z"), sunday, at("2027-03-15T00:00:00Z"))),
    ).toBe("2027-03-21T06:30:00.000Z");
    // A weekday routine at 08:00 Lisbon made before the March change is at 08:00 the week after it.
    const lisbon = { ...weekdays("Europe/Lisbon"), time: "08:00" };
    expect(
      iso(nextRecurrenceRunAt(at("2026-03-27T08:00:00Z"), lisbon, at("2026-04-02T12:00:00Z"))),
    ).toBe("2026-04-03T07:00:00.000Z");
  });

  it("keeps a routine's time through a change of its days, and takes a new deadline's time", async () => {
    const { faux, session, deliver, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("change_schedule", {
            id: "schedule:stretch",
            recurrence: { ...weekdays("Europe/Lisbon"), days: ["mon", "wed", "fri"] },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Mondays, Wednesdays and Fridays now.")]),
    ]);
    try {
      // A weekday routine at 08:00 whose next run, on Tuesday 6 January 2026, a change moves to Mon/Wed/Fri.
      await deliver({
        id: "schedule:stretch",
        instruction: "Stretch",
        runAt: at("2026-01-06T08:00:00Z"),
        recurrence: { ...weekdays("Europe/Lisbon"), time: "08:00" },
      });
      await ask("Only Mondays, Wednesdays and Fridays.");
      expect((await results()).at(-1)?.isError).toBe(false);
      const [changed] = await live();
      expect(changed?.input).toMatchObject({
        runAt: at("2026-01-07T08:00:00Z"),
        recurrence: { days: ["mon", "wed", "fri"], time: "08:00" },
      });

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("change_schedule", {
              id: (changed?.input as ScheduledInstruction).id,
              at: "2026-01-09T09:30:00+00:00",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("At 09:30 from Friday.")]),
      ]);
      await ask("Make it 09:30 from Friday.");
      expect((await results()).at(-1)?.isError).toBe(false);
      expect((await live())[0]?.input).toMatchObject({
        runAt: at("2026-01-09T09:30:00Z"),
        recurrence: { days: ["mon", "wed", "fri"], time: "09:30" },
      });
    } finally {
      await session.close(context);
    }
  });

  it("runs a routine moved to another timezone at its own time there, from its next run on", async () => {
    const { faux, session, deliver, ask, results, live, setClock } = await openScheduleTools();
    const moveTo = (id: string, timezone: string) =>
      fauxAssistantMessage(
        [fauxToolCall("change_schedule", { id, recurrence: { ...weekdays(timezone) } })],
        { stopReason: "toolUse" },
      );
    faux.setResponses([
      moveTo("schedule:stand-up", "America/New_York"),
      fauxAssistantMessage([fauxText("New York time now.")]),
    ]);
    try {
      // A weekday routine at 08:00 UTC, next due Tuesday 6 January 2026, moved to New York (UTC-5 in January).
      await deliver({
        id: "schedule:stand-up",
        instruction: "Post the stand-up notes",
        runAt: at("2026-01-06T08:00:00Z"),
        recurrence: { ...weekdays("UTC"), time: "08:00" },
      });
      await ask("Use New York time for the stand-up notes.");
      expect((await results()).at(-1)?.isError).toBe(false);
      const [moved] = await live();
      expect(moved?.input).toMatchObject({
        runAt: at("2026-01-06T13:00:00Z"),
        recurrence: { timezone: "America/New_York", time: "08:00" },
      });

      // Moved to Tokyo at 07:00 UTC on Tuesday, when Tuesday 08:00 in Tokyo has passed: Wednesday's 08:00 is next.
      setClock(at("2026-01-06T07:00:00Z"));
      faux.setResponses([
        moveTo((moved?.input as ScheduledInstruction).id, "Asia/Tokyo"),
        fauxAssistantMessage([fauxText("Tokyo time now.")]),
      ]);
      await ask("Use Tokyo time instead.");
      expect((await results()).at(-1)?.isError).toBe(false);
      expect((await live())[0]?.input).toMatchObject({
        runAt: at("2026-01-06T23:00:00Z"),
        recurrence: { timezone: "Asia/Tokyo", time: "08:00" },
      });
    } finally {
      await session.close(context);
    }
  });

  it("stores a chosen-days routine's timezone alias under its canonical name, and any other as given", async () => {
    const { faux, session, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Stretch",
            at: "2026-01-05T13:00:00+00:00",
            recurrence: weekdays("US/Eastern"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Every weekday at 8:00.")]),
      fauxAssistantMessage(
        [
          fauxToolCall("schedule", {
            instruction: "Drink water",
            at: "2026-01-05T14:00:00+00:00",
            recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "US/Eastern" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Every day at 9:00.")]),
    ]);
    try {
      await ask("Every weekday at 8:00 AM Eastern, remind me to stretch.");
      expect((await results()).at(-1)?.isError).toBe(false);
      await ask("Every day at 9:00 AM Eastern, remind me to drink water.");
      expect((await results()).at(-1)?.isError).toBe(false);
      const inputs = (await live()).map(({ input }) => input as ScheduledInstruction);
      expect(inputs.find(({ instruction }) => instruction === "Stretch")).toMatchObject({
        runAt: at("2026-01-05T13:00:00Z"),
        recurrence: { timezone: "America/New_York", time: "08:00" },
      });
      // A recurrence without days keeps the name it was given, so the supervisor compares it as it always has.
      expect(
        inputs.find(({ instruction }) => instruction === "Drink water")?.recurrence,
      ).toStrictEqual({ cadence: { unit: "day", interval: 1 }, timezone: "US/Eastern" });
    } finally {
      await session.close(context);
    }
  });

  it("runs on Monday, Wednesday and Friday only, and catches up to the next listed day after a gap", () => {
    const monWedFri: ScheduleRecurrence = {
      cadence: { unit: "day", interval: 1 },
      timezone: "Europe/Lisbon",
      days: ["mon", "wed", "fri"],
    };
    const after = (previous: string, now = previous) =>
      iso(nextRecurrenceRunAt(at(previous), monWedFri, at(now)));
    expect(after("2026-11-23T09:00:00Z")).toBe("2026-11-25T09:00:00.000Z");
    expect(after("2026-11-25T09:00:00Z")).toBe("2026-11-27T09:00:00.000Z");
    expect(after("2026-11-27T09:00:00Z")).toBe("2026-11-30T09:00:00.000Z");
    // Paused from Monday to Thursday noon: Wednesday is missed, and Friday is next.
    expect(after("2026-11-23T09:00:00Z", "2026-11-26T12:00:00Z")).toBe("2026-11-27T09:00:00.000Z");
    // A first deadline on a day it leaves out moves to the next listed day; one on a listed day stays.
    expect(iso(firstRunAt(at("2026-11-24T09:00:00Z"), monWedFri))).toBe("2026-11-25T09:00:00.000Z");
    expect(iso(firstRunAt(at("2026-11-25T09:00:00Z"), monWedFri))).toBe("2026-11-25T09:00:00.000Z");
    expect(daysLabel(["mon", "wed", "fri"])).toBe("Mon, Wed, Fri");
    expect(daysLabel(WEEKDAYS_ONLY)).toBe("Weekdays");
  });

  it("leaves a stored recurrence without days exactly as it was", async () => {
    const daily: ScheduleRecurrence = {
      cadence: { unit: "day", interval: 1 },
      timezone: "Europe/Lisbon",
    };
    // A daily routine runs on the weekend too, and its first deadline is never moved.
    expect(
      iso(nextRecurrenceRunAt(at("2026-11-20T08:00:00Z"), daily, at("2026-11-20T08:00:00Z"))),
    ).toBe("2026-11-21T08:00:00.000Z");
    expect(iso(firstRunAt(at("2026-11-21T08:00:00Z"), daily))).toBe("2026-11-21T08:00:00.000Z");

    // A stored delivery without days arms a successor whose recurrence has no days either, and lists as before.
    const { faux, session, deliver, live } = await openScheduleTools();
    faux.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
    try {
      const delivery = await deliver({
        id: "schedule:daily",
        instruction: "Check the oven",
        runAt: NOW - 1,
        recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
      });
      await session.waitForTask(delivery, context);
      await drain(session);
      const [next] = await live();
      expect(next?.input).toMatchObject({ from: "schedule:daily", runAt: NOW - 1 + DAY_MS });
      expect((next?.input as ScheduledInstruction).recurrence).toStrictEqual({
        cadence: { unit: "day", interval: 1 },
        timezone: "UTC",
      });
    } finally {
      await session.close(context);
    }
    const list = new ScheduledList();
    list.track({
      kind,
      input: { id: "schedule:old", instruction: "Check the oven", runAt: NOW, recurrence: daily },
      state: { status: "sleeping", checkpoint: { phase: "mark" } },
    });
    list.track({
      kind,
      input: {
        id: "schedule:new",
        instruction: "Post the watch list",
        runAt: at("2026-11-23T08:00:00Z"),
        recurrence: weekdays("Europe/Lisbon"),
      },
      state: { status: "sleeping", checkpoint: { phase: "mark" } },
    });
    expect(list.list()).toEqual([
      {
        id: "schedule:old",
        title: "Check the oven",
        instruction: "Check the oven",
        nextAt: NOW,
        every: "day",
        routine: "schedule:old",
      },
      {
        id: "schedule:new",
        title: "Post the watch list",
        instruction: "Post the watch list",
        nextAt: at("2026-11-23T08:00:00Z"),
        // A client that predates days still reads "Every weekday".
        every: "weekday",
        days: WEEKDAYS_ONLY,
        time: "08:00",
        timezone: "Europe/Lisbon",
        routine: "schedule:new",
      },
    ]);
  });

  it("refuses days it cannot keep, with nothing scheduled", async () => {
    const attempts = [
      // Days name when it runs, so another cadence is refused rather than guessed at.
      { cadence: { unit: "week", interval: 1 }, timezone: "Europe/Lisbon", days: ["mon"] },
      { cadence: { unit: "day", interval: 2 }, timezone: "Europe/Lisbon", days: ["mon"] },
      { cadence: { unit: "hour", interval: 1 }, timezone: "Europe/Lisbon", days: ["mon"] },
      { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Lisbon", days: [] },
      { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Lisbon", days: ["mon", "mon"] },
      { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Lisbon", days: ["monday"] },
    ];
    const { faux, session, ask, results, live } = await openScheduleTools();
    faux.setResponses(
      attempts.flatMap((recurrence) => [
        fauxAssistantMessage(
          [
            fauxToolCall("schedule", {
              instruction: "Post the watch list",
              delaySeconds: 3_600,
              recurrence,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("That did not work.")]),
      ]),
    );
    try {
      for (const recurrence of attempts) {
        await ask(`Schedule ${JSON.stringify(recurrence)}`);
        expect({ recurrence, isError: (await results()).at(-1)?.isError }).toEqual({
          recurrence,
          isError: true,
        });
      }
      // The cadence refusal names what to use instead.
      expect((await results())[0]?.text).toContain('{"unit": "day", "interval": 1}');
      expect(await live()).toEqual([]);
    } finally {
      await session.close(context);
    }
  });

  it("always runs next on a listed day, strictly after now, at the routine's local time", () => {
    // A small seeded generator, so a failure names the case that broke and reruns the same way.
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const zones = ["Europe/Lisbon", "America/New_York", "Australia/Sydney", "Asia/Tokyo", "UTC"];
    const all: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const QUARTER = 15 * 60_000;
    for (let sample = 0; sample < 120; sample++) {
      const timezone = pick(zones);
      let days = all.filter(() => random() < 0.4);
      if (days.length === 0) days = [pick(all)];
      const recurrence: ScheduleRecurrence = { cadence: { unit: "day", interval: 1 }, timezone };
      const withDays = { ...recurrence, days };
      // A deadline on a quarter hour between 06:00 and 22:45 UTC in 2026, clear of every listed zone's DST gap.
      const base = at("2026-01-01T00:00:00Z") + Math.floor(random() * 364) * DAY_MS;
      const asked = base + (24 + Math.floor(random() * 68)) * QUARTER;
      const first = firstRunAt(asked, withDays);
      const wanted = wallClock(asked, timezone).time;
      const label = { sample, timezone, days, asked: iso(asked) };
      expect({ ...label, ok: first >= asked }).toEqual({ ...label, ok: true });
      expect({ ...label, ...wallClock(first, timezone) }).toEqual({
        ...label,
        day: expect.toBeOneOf(days),
        time: wanted,
      });
      const now =
        first + Math.floor(random() * 30 * 96) * QUARTER + Math.floor(random() * 2) * 60_000;
      const next = nextRecurrenceRunAt(first, withDays, now);
      const clock = wallClock(next, timezone);
      expect({ ...label, now: iso(now), after: next > now, ...clock }).toEqual({
        ...label,
        now: iso(now),
        after: true,
        day: expect.toBeOneOf(days),
        time: wanted,
      });
      // And it is the first such time: no listed day at that local time lies between now and it.
      for (let t = Math.floor(now / QUARTER) * QUARTER + QUARTER; t < next; t += QUARTER) {
        const each = wallClock(t, timezone);
        expect({
          ...label,
          now: iso(now),
          skipped: iso(t),
          hit: days.includes(each.day) && each.time === wanted,
        }).toEqual({
          ...label,
          now: iso(now),
          skipped: iso(t),
          hit: false,
        });
      }
    }
  });
});
