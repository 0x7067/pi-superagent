import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { formatScheduledInstruction } from "../src/protocol.ts";
import {
  DeliverScheduledInstruction,
  ScheduleDeliveries,
  ScheduledList,
  type ScheduleRecurrence,
  type ScheduledInstruction,
} from "../src/schedule.ts";
import {
  createCancelScheduleTool,
  createChangeScheduleTool,
  listSchedulesTool,
  MAX_FOLLOW_UP_DEPTH,
  nothingToReportTool,
  scheduleTool,
} from "../src/tools.ts";

const context = BACKGROUND_CONTEXT;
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
  const openScheduledSession = async (responses: AssistantMessage[]) => {
    const faux = fauxProvider();
    faux.setResponses(responses);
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
    let clock = NOW;
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => clock },
      context,
    );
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
            DeliverScheduledInstruction,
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
      { id: "schedule:a", title: "Check the oven", nextAt: NOW + 1_000, every: "day" },
      { id: "schedule:b", title: "Check the oven", nextAt: NOW + 2_000 },
      { id: "schedule:c", title: "Check the oven", nextAt: NOW + 3_000, every: "2 weeks" },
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
async function openScheduleTools() {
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
  ];
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "schedule", tasks: [DeliverScheduledInstruction], tools }),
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
    readonly recurrence?: {
      cadence: { unit: "minute" | "hour" | "day" | "week" | "month"; interval: number };
      timezone: string;
    };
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

  it("refuses a recurring instruction that would look at this session's work a model turn at a time", async () => {
    const { faux, session, ask, results, live } = await openScheduleTools();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            {
              instruction:
                "Read work_items and each open pull request, and decide what needs attention.",
              recurrence: { cadence: { unit: "hour", interval: 1 }, timezone: "UTC" },
            },
            { id: "supervise" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("The harness does that itself.")]),
      // The same words as a one-off report are a person's own reminder, and are kept.
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            {
              instruction:
                "Read work_items and each open pull request, and decide what needs attention.",
              delaySeconds: 600,
            },
            { id: "report" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("One report in ten minutes.")]),
    ]);
    try {
      await ask("Supervise yourself hourly");
      const refused = (await results()).at(-1)!;
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("supervises its own work itself");
      expect(await live()).toEqual([]);

      await ask("And tell me in ten minutes what is open");
      expect((await results()).at(-1)!.isError).toBe(false);
      expect(await live()).toHaveLength(1);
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

      await ask("Cancel the unknown one.");
      expect((await results()).at(-1)?.isError).toBe(true);
      expect((await results()).at(-1)?.text).toContain(
        '"schedule:unknown" names no scheduled instruction in this conversation',
      );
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
