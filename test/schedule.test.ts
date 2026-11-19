import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { formatScheduledInstruction } from "../src/protocol.ts";
import { DeliverScheduledInstruction, ScheduleDeliveries, ScheduledList } from "../src/schedule.ts";
import {
  cancelScheduleTool,
  changeScheduleTool,
  listSchedulesTool,
  nothingToReportTool,
  scheduleTool,
} from "../src/tools.ts";

const context = BACKGROUND_CONTEXT;
/** The instant the harness clock reads unless a test names another. */
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

describe("scheduled instructions", () => {
  it("delivers a due instruction without recursively scheduling it", async () => {
    const now = NOW;
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("schedule", { instruction: "Check the oven", delaySeconds: 5 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Check the oven.")]),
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
      const scheduled = {
        id: "schedule:due",
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: now - 1,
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

      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
      expect((await root.context(context)).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: "Scheduled instruction due now: Check the oven",
          }),
          expect.objectContaining({
            role: "toolResult",
            isError: true,
          }),
        ]),
      );
    } finally {
      await harness.close(context);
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

describe("managing scheduled instructions", () => {
  type Answer = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0][number];
  const context = BACKGROUND_CONTEXT;

  /** A harness whose main conversation can schedule, list, cancel and change. */
  const open = async (answers: Answer[], now = NOW) => {
    const faux = fauxProvider();
    faux.setResponses(answers);
    const models = createModels();
    models.setProvider(faux.provider);
    const registrations = [
      scheduleTool,
      listSchedulesTool,
      cancelScheduleTool,
      changeScheduleTool,
      nothingToReportTool,
    ];
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "schedule",
        tasks: [DeliverScheduledInstruction],
        tools: registrations,
      }),
    );
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => now },
      context,
    );
    const root = await harness.root(context);
    await root.configure(
      { model: { provider: "faux", modelId: "faux-1" }, tools: registrations },
      context,
    );
    return { harness, root, faux };
  };

  /** The delivery a test makes by hand, as `schedule` would have made it. */
  const deliver = (
    harness: Awaited<ReturnType<typeof open>>["harness"],
    root: Awaited<ReturnType<typeof open>>["root"],
    scheduled: {
      id: string;
      instruction?: string;
      runAt?: number;
      recurrence?: {
        cadence: { unit: "minute" | "hour" | "day" | "week" | "month"; interval: number };
        timezone: string;
      };
    },
  ) =>
    root.commit(
      (tx) =>
        tx.createTask(
          DeliverScheduledInstruction,
          {
            id: scheduled.id,
            conversationId: root.id,
            instruction: scheduled.instruction ?? "Check the oven",
            runAt: scheduled.runAt ?? NOW + 3_600_000,
            ...(scheduled.recurrence === undefined ? {} : { recurrence: scheduled.recurrence }),
          },
          { ownership: { kind: "conversation" }, background: true },
        ),
      context,
    );

  /** The live delivery tasks: what waits for its time, or is being carried out. */
  const liveTasks = async (harness: Awaited<ReturnType<typeof open>>["harness"]) =>
    (await harness.inspect(context)).tasks
      .filter(({ record }) => record.kind === DeliverScheduledInstruction.definition.name)
      .map(
        ({ record }) =>
          record.input as { id: string; instruction: string; runAt: number; recurrence?: unknown },
      );

  /** The words of a message's content: a string, or the text parts of a list. */
  const wordsOf = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .flatMap((part) =>
        typeof part === "object" && part !== null && "text" in part
          ? [String((part as { text: unknown }).text)]
          : [],
      )
      .join("");
  };

  /** Every tool result of the conversation, as the model reads it. */
  const resultsOf = async (root: Awaited<ReturnType<typeof open>>["root"]) =>
    (await root.context(context)).messages.flatMap((message) =>
      message.role === "toolResult"
        ? [{ text: wordsOf(message.content), isError: message.isError === true }]
        : [],
    );

  const daily = { cadence: { unit: "day" as const, interval: 1 }, timezone: "Europe/Vienna" };
  const weekly = { cadence: { unit: "week" as const, interval: 2 }, timezone: "America/New_York" };

  it("lists what waits, soonest first, with its id, its next time in plain words and its cadence", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage([fauxToolCall("list_schedules", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Listed.")]),
    ]);
    try {
      await deliver(harness, root, {
        id: "schedule:later",
        instruction: "Water the plants",
        runAt: NOW + 7_200_000,
      });
      await deliver(harness, root, {
        id: "schedule:soon",
        instruction: "Dependency check",
        runAt: NOW + 120_000,
        recurrence: daily,
      });
      await (
        await root.submit({ type: "input", content: "What is scheduled?" }, context)
      ).wait(context);

      const [result] = await resultsOf(root);
      expect(result?.isError).toBe(false);
      const text = result?.text ?? "";
      expect(text).toContain("2 instructions are scheduled in this session:");
      // Soonest first, the deadline in plain words, and what each one does.
      expect(text.indexOf("schedule:soon")).toBeLessThan(text.indexOf("schedule:later"));
      expect(text).toContain('"Dependency check"');
      expect(text).toContain("in 2 minutes");
      expect(text).toContain("every day (Europe/Vienna)");
      expect(text).toContain("in 2 hours");
      expect(text).toContain("once");
    } finally {
      await harness.close(context);
    }
  });

  it("says plainly when nothing is scheduled", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage([fauxToolCall("list_schedules", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Nothing.")]),
    ]);
    try {
      await (
        await root.submit({ type: "input", content: "What is scheduled?" }, context)
      ).wait(context);
      const [result] = await resultsOf(root);
      expect(result).toEqual({ text: "Nothing is scheduled in this session.", isError: false });
    } finally {
      await harness.close(context);
    }
  });

  it("cancels a one-off so it never runs, answers a second cancel as already cancelled, and refuses an id it does not hold", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [fauxToolCall("cancel_schedule", { scheduleId: "schedule:one" }, { id: "first" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("cancel_schedule", { scheduleId: "schedule:one" }, { id: "second" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("cancel_schedule", { scheduleId: "schedule:other" }, { id: "unknown" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    try {
      const task = await deliver(harness, root, { id: "schedule:one" });
      await (
        await root.submit({ type: "input", content: "Cancel the oven check" }, context)
      ).wait(context);

      const [cancelled, twice, unknown] = await resultsOf(root);
      expect(cancelled?.isError).toBe(false);
      expect(cancelled?.text).toContain("Cancelled schedule:one");
      expect(cancelled?.text).toContain("will not run");
      expect(twice).toEqual({
        text: "schedule:one was already cancelled: nothing is scheduled under that id.",
        isError: false,
      });
      expect(unknown?.isError).toBe(true);
      expect(unknown?.text).toContain("is not an active schedule here");

      // The delivery ended before its time, so nothing waits and nothing can run.
      const settled = await harness.waitForTask(task, context);
      expect(settled.state.outcome).toEqual({ status: "aborted" });
      expect(await liveTasks(harness)).toEqual([]);
      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await harness.close(context);
    }
  });

  it("cancels a recurring instruction for good: no successor appears after the cancel", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [fauxToolCall("cancel_schedule", { scheduleId: "schedule:recurring" }, { id: "stop" })],
        { stopReason: "toolUse" },
      ),
      // The successor a cancelled chain must never make is asked for afterwards, and refused.
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            { instruction: "Check the oven", sourceScheduleId: "schedule:recurring" },
            { id: "successor" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Stopped.")]),
    ]);
    try {
      await deliver(harness, root, {
        id: "schedule:recurring",
        runAt: NOW + 3_600_000,
        recurrence: daily,
      });
      await (
        await root.submit({ type: "input", content: "Stop the daily check" }, context)
      ).wait(context);

      const [cancelled, successor] = await resultsOf(root);
      expect(cancelled?.text).toContain("Cancelled schedule:recurring");
      expect(successor?.isError).toBe(true);
      expect(successor?.text).toContain("does not identify an active scheduled delivery");
      // No delivery waits any more: the cancelled one ended, and no successor took its place.
      expect(await liveTasks(harness)).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("cancels an instruction being carried out by stopping its chain, so the run may finish and no successor is made", async () => {
    const { harness, root } = await open([
      // The delivery's own run: it cancels itself, then asks for the successor its repetition would make.
      fauxAssistantMessage(
        [fauxToolCall("cancel_schedule", { scheduleId: "schedule:live" }, { id: "stop" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "schedule",
            { instruction: "Check the oven", sourceScheduleId: "schedule:live" },
            { id: "successor" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "quiet" })], {
        stopReason: "toolUse",
      }),
    ]);
    try {
      const task = await deliver(harness, root, {
        id: "schedule:live",
        runAt: NOW - 1,
        recurrence: daily,
      });
      await harness.waitForTask(task, context);

      const [cancelled, successor] = await resultsOf(root);
      expect(cancelled?.text).toContain("Cancelled schedule:live while it was being carried out");
      expect(successor?.isError).toBe(false);
      expect(successor?.text).toContain("No successor was scheduled");
      expect(await liveTasks(harness)).toEqual([]);
      expect(await harness.snapshot(ScheduleDeliveries, context)).toEqual({ active: [] });
    } finally {
      await harness.close(context);
    }
  });

  it("changes an instruction's deadline and recurrence under a new id, and keeps its words", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:check", delaySeconds: 7_200, recurrence: weekly },
            { id: "move" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Moved.")]),
    ]);
    try {
      const task = await deliver(harness, root, {
        id: "schedule:check",
        instruction: "Check the oven",
        recurrence: daily,
      });
      await (
        await root.submit({ type: "input", content: "Make it ten, not nine" }, context)
      ).wait(context);

      const [changed] = await resultsOf(root);
      expect(changed?.isError).toBe(false);
      expect(changed?.text).toContain('Moved "Check the oven" to in 2 hours');
      expect(changed?.text).toContain("every 2 weeks (America/New_York)");
      expect(changed?.text).toContain("schedule:check) is cancelled");
      // The old delivery took the change: it ended, and the instruction waits under a new id with the same words.
      expect((await harness.waitForTask(task, context)).state.outcome).toEqual({
        status: "aborted",
      });
      const live = await liveTasks(harness);
      expect(live).toEqual([
        {
          id: expect.stringMatching(/^schedule:\d+$/),
          conversationId: root.id,
          instruction: "Check the oven",
          runAt: NOW + 7_200_000,
          recurrence: weekly,
        },
      ]);
      expect(live[0]?.id).not.toBe("schedule:check");
    } finally {
      await harness.close(context);
    }
  });

  it("keeps the cadence a change does not name, and clears it for an instruction that stops repeating", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:keep", delaySeconds: 600 },
            { id: "keep" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:clear", delaySeconds: 600, once: true },
            { id: "once" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Moved both.")]),
    ]);
    try {
      await deliver(harness, root, {
        id: "schedule:keep",
        instruction: "Check the oven",
        recurrence: daily,
      });
      await deliver(harness, root, {
        id: "schedule:clear",
        instruction: "Water the plants",
        recurrence: daily,
      });
      await (await root.submit({ type: "input", content: "Move both" }, context)).wait(context);

      const live = await liveTasks(harness);
      expect(live).toHaveLength(2);
      expect(live.find(({ instruction }) => instruction === "Check the oven")).toEqual({
        id: expect.stringMatching(/^schedule:\d+$/),
        conversationId: root.id,
        instruction: "Check the oven",
        runAt: NOW + 600_000,
        recurrence: daily,
      });
      expect(live.find(({ instruction }) => instruction === "Water the plants")).toEqual({
        id: expect.stringMatching(/^schedule:\d+$/),
        conversationId: root.id,
        instruction: "Water the plants",
        runAt: NOW + 600_000,
      });
      const [kept, cleared] = await resultsOf(root);
      expect(kept?.text).toContain("every day (Europe/Vienna)");
      expect(cleared?.text).toContain("once");
    } finally {
      await harness.close(context);
    }
  });

  it("refuses a change that names nothing and one that lands in the past, without touching what waits", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:none", delaySeconds: 600 },
            { id: "missing" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:past", at: new Date(NOW - 60_000).toISOString() },
            { id: "past" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Nothing changed.")]),
    ]);
    try {
      await deliver(harness, root, { id: "schedule:past", instruction: "Check the oven" });
      await (await root.submit({ type: "input", content: "Move these" }, context)).wait(context);

      const [missing, past] = await resultsOf(root);
      expect(missing?.isError).toBe(true);
      expect(missing?.text).toContain("is not an active schedule here");
      expect(past?.isError).toBe(true);
      expect(past?.text).toContain("at must be in the future");
      // Nothing was created and nothing was stopped.
      expect(await liveTasks(harness)).toEqual([
        {
          id: "schedule:past",
          conversationId: root.id,
          instruction: "Check the oven",
          runAt: NOW + 3_600_000,
        },
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("refuses to change an instruction while it is being carried out", async () => {
    const { harness, root } = await open([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "change_schedule",
            { scheduleId: "schedule:busy", delaySeconds: 600 },
            { id: "move" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("nothing_to_report", {}, { id: "quiet" })], {
        stopReason: "toolUse",
      }),
    ]);
    try {
      const task = await deliver(harness, root, {
        id: "schedule:busy",
        runAt: NOW - 1,
        recurrence: daily,
      });
      await harness.waitForTask(task, context);

      const [refused] = await resultsOf(root);
      expect(refused?.isError).toBe(true);
      expect(refused?.text).toContain("is being carried out right now");
      // Neither delivery exists any more: the one that ran is over, and no second one was made.
      expect(await liveTasks(harness)).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });
});
