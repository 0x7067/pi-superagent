import type { JsonValue } from "@earendil-works/chord/json";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { defineDoc, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  cancelScheduledInstruction,
  changeScheduledInstruction,
  DeliverScheduledInstruction,
  deliveryWaits,
  describeCadence,
  describeDeadline,
  liveDeliveries,
  nextRecurrenceRunAt,
  type ScheduleCancel,
  type ScheduleChange,
  type ScheduleRecurrence,
  type ScheduledInstruction,
  ScheduleDeliveries,
} from "./schedule.ts";
import { MAX_PROMPT_CHARACTERS } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";

const WEATHER_CONDITIONS = ["sunny", "partly cloudy", "overcast", "light rain"] as const;

export const getWeatherTool = {
  name: "get_weather",
  description: "Get the current weather for a location. Use when the user asks about the weather.",
  parameters: obj({
    location: str({ description: "The city or location to check weather for" }),
  }),
  replay: "safe",
  execute: async ({ location }: { location: string }) => {
    const condition = WEATHER_CONDITIONS[Math.floor(Math.random() * WEATHER_CONDITIONS.length)];
    const temperature = Math.floor(55 + Math.random() * 35);
    const weather = {
      location,
      temperature: `${temperature}°F`,
      condition,
      note: "Mock data; connect a weather MCP server for real forecasts.",
    };
    return {
      output: [{ type: "text" as const, text: JSON.stringify(weather) }],
      details: weather,
    };
  },
} satisfies ToolRegistration;

export const SCHEDULE_TOOL_NAME = "schedule";

const MAX_DELAY_SECONDS = 366 * 24 * 60 * 60;
const TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/i;

/** One instruction as the list tells it, and as the Activity sheet shows it too. */
const LISTED_INSTRUCTION_CHARS = 240;

/** The schedule a tool task created or moved, so a safe replay returns it instead of acting twice. */
const ScheduleIntent = defineDoc<{
  scheduled?: ScheduledInstruction;
  /** The answer a cancel gave: the instruction it stopped, and when that one would have run. */
  cancelled?: {
    kind: "cancelled";
    instruction: string;
    runAt: number;
    recurrence?: ScheduleRecurrence;
  };
  /** The delivery a change moved the instruction to. */
  changed?: {
    kind: "changed";
    from: string;
    instruction: string;
    runAt: number;
    recurrence?: ScheduleRecurrence;
  };
}>({
  kind: "app.schedule-intent",
  version: 1,
  scope: "task",
  initial: () => ({}),
  // Written once per tool task.
  checkpointWhen: () => false,
});

type ScheduleArguments = {
  readonly instruction: string;
  readonly delaySeconds?: number;
  readonly at?: string;
  readonly recurrence?: ScheduleRecurrence;
  readonly sourceScheduleId?: string;
};

function resolveRunAt(
  { delaySeconds, at }: { readonly delaySeconds?: number; readonly at?: string },
  now: number,
): number {
  if ((delaySeconds === undefined) === (at === undefined)) {
    throw new Error("Provide exactly one of delaySeconds or at");
  }
  if (delaySeconds !== undefined) return now + delaySeconds * 1000;
  const runAt = TIMEZONE_SUFFIX.test(at!) ? Date.parse(at!) : Number.NaN;
  if (!Number.isFinite(runAt)) {
    throw new Error("at must be an ISO 8601 date-time with a timezone offset");
  }
  if (runAt <= now) throw new Error("at must be in the future");
  if (runAt > now + MAX_DELAY_SECONDS * 1000) throw new Error("at is too far in the future");
  return runAt;
}

function validateRecurrence(
  recurrence: ScheduleRecurrence | undefined,
): ScheduleRecurrence | undefined {
  if (recurrence === undefined) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: recurrence.timezone }).format(0);
  } catch (error) {
    throw new Error("recurrence.timezone must be a valid IANA timezone", { cause: error });
  }
  return recurrence;
}

function copyScheduledInstruction(scheduled: ScheduledInstruction): ScheduledInstruction {
  return {
    id: scheduled.id,
    conversationId: scheduled.conversationId,
    instruction: scheduled.instruction,
    runAt: scheduled.runAt,
    ...(scheduled.recurrence === undefined
      ? {}
      : {
          recurrence: {
            cadence: {
              unit: scheduled.recurrence.cadence.unit,
              interval: scheduled.recurrence.cadence.interval,
            },
            timezone: scheduled.recurrence.timezone,
          },
        }),
  };
}

const scheduleResult = (scheduled: ScheduledInstruction, now: number) => {
  const runAt = new Date(scheduled.runAt).toISOString();
  const seconds = Math.max(0, Math.round((scheduled.runAt - now) / 1000));
  return {
    output: [
      {
        type: "text" as const,
        text: `Scheduled. At ${runAt} (in ${seconds} seconds) this conversation will receive: ${JSON.stringify(scheduled.instruction)}. Nothing further is needed now.`,
      },
    ],
    details: {
      id: scheduled.id,
      instruction: scheduled.instruction,
      runAt,
      ...(scheduled.recurrence === undefined ? {} : { recurrence: scheduled.recurrence }),
    },
  };
};

/**
 * Creates a delivery task that sleeps until its deadline. The Harness reports the sleep through `onWake`, so the
 * tool does not touch the Durable Object alarm.
 */
export const scheduleTool: ToolRegistration = {
  name: SCHEDULE_TOOL_NAME,
  description:
    "Schedule an instruction to be delivered to this conversation at a later time. The conversation resumes then with the instruction as its input and carries it out with its normal tools. Use this whenever the user wants something to happen later; scheduling is the complete response to such a request.",
  parameters: obj({
    instruction: str({
      minLength: 1,
      maxLength: MAX_PROMPT_CHARACTERS,
      description:
        "What to do when the schedule fires, phrased as a self-contained request without timing words, e.g. 'Check the weather in London'",
    }),
    delaySeconds: opt(
      int({
        minimum: 1,
        maximum: MAX_DELAY_SECONDS,
        description: "Run after this many seconds. Use for relative times such as 'in 10 minutes'",
      }),
    ),
    at: opt(
      str({
        description:
          "Run at this ISO 8601 date-time with a timezone offset, e.g. 2026-10-01T09:00:00+02:00. Use for absolute times; provide exactly one of delaySeconds or at",
      }),
    ),
    recurrence: opt(
      obj({
        cadence: obj({
          unit: oneOf(["minute", "hour", "day", "week", "month"]),
          interval: int({ minimum: 1, maximum: 10_000 }),
        }),
        timezone: str({
          minLength: 1,
          maxLength: 100,
          description: "IANA timezone, e.g. Europe/Vienna or America/New_York",
        }),
      }),
    ),
    sourceScheduleId: opt(
      str({
        description:
          "When scheduling the next occurrence of a recurring instruction, the schedule ID given in its delivery. Omit delaySeconds, at, and recurrence because the source determines them",
      }),
    ),
  }),
  replay: "safe",
  execute: async (args: ScheduleArguments, api, context) => {
    const existing = (await api.snapshot(ScheduleIntent, api.taskId, context))?.scheduled;
    if (existing !== undefined) return scheduleResult(existing, api.now());

    // Deadlines are stored on the Harness clock, which the sleeping delivery task wakes on.
    const now = api.now();
    let persisted: ScheduledInstruction | undefined;
    if (args.sourceScheduleId !== undefined) {
      if (
        args.delaySeconds !== undefined ||
        args.at !== undefined ||
        args.recurrence !== undefined
      ) {
        throw new Error(
          "A recurring successor derives its deadline and recurrence from sourceScheduleId; omit delaySeconds, at, and recurrence",
        );
      }
      const created = await api.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        const source = deliveries.active.find(
          (delivery) =>
            delivery.conversationId === api.conversationId &&
            delivery.scheduleId === args.sourceScheduleId,
        );
        if (source === undefined) {
          throw new Error("sourceScheduleId does not identify an active scheduled delivery");
        }
        // A person cancelled this chain while it ran: the successor is not created, and the run is told so plainly.
        if (source.cancelled === true) return undefined;
        if (source.recurrence === undefined) {
          throw new Error("the source schedule has no structured recurrence policy");
        }
        if (source.successor !== undefined) return copyScheduledInstruction(source.successor);
        const sourceRecurrence: ScheduleRecurrence = {
          cadence: {
            unit: source.recurrence.cadence.unit,
            interval: source.recurrence.cadence.interval,
          },
          timezone: source.recurrence.timezone,
        };
        const scheduled: ScheduledInstruction = {
          id: `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`,
          conversationId: api.conversationId,
          instruction: source.instruction,
          runAt: nextRecurrenceRunAt(source.runAt, sourceRecurrence, now),
          recurrence: sourceRecurrence,
        };
        source.successor = scheduled;
        await tx.createTask(DeliverScheduledInstruction, scheduled, {
          ownership: { kind: "conversation" },
          conversationId: api.conversationId,
          background: true,
        });
        return scheduled;
      }, context);
      persisted = created;
    } else {
      const recurrence = validateRecurrence(args.recurrence);
      const requested: ScheduledInstruction = {
        id: `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`,
        conversationId: api.conversationId,
        instruction: args.instruction,
        runAt: resolveRunAt(args, now),
        ...(recurrence === undefined ? {} : { recurrence }),
      };
      const deliveries = await api.snapshot(ScheduleDeliveries, context);
      if (
        deliveries?.active.some(({ conversationId }) => conversationId === api.conversationId) ===
        true
      ) {
        throw new Error(
          "schedule may run during a scheduled delivery only to create its recurring successor",
        );
      }
      persisted = await api.commit(async (tx) => {
        const intent = await tx.doc(ScheduleIntent, api.taskId);
        if (intent.scheduled !== undefined) return intent.scheduled;
        intent.scheduled = requested;
        await tx.createTask(DeliverScheduledInstruction, requested, {
          ownership: { kind: "conversation" },
          conversationId: api.conversationId,
          background: true,
        });
        return requested;
      }, context);
    }
    // The chain ended: a person cancelled this instruction while this run was carrying it out.
    if (persisted === undefined) {
      const source = args.sourceScheduleId ?? "";
      return {
        output: [
          {
            type: "text" as const,
            text: `No successor was scheduled: the scheduled instruction ${JSON.stringify(source)} was cancelled while it was being carried out, and a cancelled instruction does not repeat again. Nothing further is scheduled.`,
          },
        ],
        details: { id: source, cancelled: true },
      };
    }
    return scheduleResult(persisted, now);
  },
};

export const LIST_SCHEDULES_TOOL_NAME = "list_schedules";

export const CANCEL_SCHEDULE_TOOL_NAME = "cancel_schedule";

export const CHANGE_SCHEDULE_TOOL_NAME = "change_schedule";

/** What a listed instruction says it will do: its first line, shortened when it is long. */
const listedInstruction = (instruction: string): string => {
  const line = instruction.trim().split("\n", 1)[0] ?? "";
  return line.length > LISTED_INSTRUCTION_CHARS
    ? line.slice(0, LISTED_INSTRUCTION_CHARS - 1) + "…"
    : line;
};

const scheduleIdParameter = str({
  minLength: 1,
  maxLength: 200,
  description:
    "The schedule id, as schedule reported it and as a recurring delivery carries it, e.g. schedule:42",
});

/**
 * What this session will deliver later, read from the deliveries it keeps: the same list the Activity sheet shows, with
 * the id a cancel or change names.
 */
export const listSchedulesTool: ToolRegistration = {
  name: LIST_SCHEDULES_TOOL_NAME,
  description:
    "List the scheduled instructions of this session, soonest first: each one's id, what it will do, when it is next due in plain words, and whether it repeats. Use it when someone asks what is scheduled, and before cancelling or changing one.",
  parameters: obj({}),
  replay: "safe",
  execute: async (_args: Record<string, never>, api, context) => {
    const now = api.now();
    const waiting = await api.commit(
      async (tx) =>
        (await liveDeliveries(tx))
          .filter(deliveryWaits)
          .sort(
            (left, right) =>
              left.input.runAt - right.input.runAt || left.input.id.localeCompare(right.input.id),
          ),
      context,
    );
    const listed = waiting.map(({ input }) => ({
      id: input.id,
      instruction: input.instruction,
      title: listedInstruction(input.instruction),
      nextAt: new Date(input.runAt).toISOString(),
      due: describeDeadline(input.runAt, now),
      every: describeCadence(input.recurrence),
      ...(input.recurrence === undefined ? {} : { recurrence: input.recurrence }),
    }));
    if (listed.length === 0) {
      return {
        output: [{ type: "text" as const, text: "Nothing is scheduled in this session." }],
        details: { scheduled: listed } as Record<string, JsonValue>,
      };
    }
    const lines = listed.map(
      ({ id, title, due, every }) => `- ${id}: ${JSON.stringify(title)} — ${due}, ${every}`,
    );
    return {
      output: [
        {
          type: "text" as const,
          text: `${listed.length === 1 ? "One instruction is" : `${listed.length} instructions are`} scheduled in this session:\n${lines.join("\n")}`,
        },
      ],
      details: { scheduled: listed } as Record<string, JsonValue>,
    };
  },
};

/**
 * Stops one instruction by its id. A waiting delivery is abort-marked, so it never runs; a recurring one that was
 * already in flight has its chain stopped instead, so the check finishing now is the last of it.
 */
export const cancelScheduleTool: ToolRegistration = {
  name: CANCEL_SCHEDULE_TOOL_NAME,
  description:
    "Cancel one scheduled instruction by the id schedule reported, so it never runs again and a recurring one stops repeating for good. Cancelling an instruction that is being carried out right now stops its chain: the check in flight may finish, and nothing further is scheduled. An id that is not an active schedule here is refused.",
  parameters: obj({ scheduleId: scheduleIdParameter }),
  replay: "safe",
  execute: async ({ scheduleId }: { scheduleId: string }, api, context) => {
    const now = api.now();
    const stored = (await api.snapshot(ScheduleIntent, api.taskId, context))?.cancelled;
    const outcome: ScheduleCancel =
      stored !== undefined
        ? { ...stored, kind: "cancelled" }
        : await api.commit(async (tx) => {
            const intent = await tx.doc(ScheduleIntent, api.taskId);
            if (intent.cancelled !== undefined) return { ...intent.cancelled, kind: "cancelled" };
            const result = await cancelScheduledInstruction(tx, scheduleId);
            if (result.kind === "cancelled") {
              intent.cancelled = {
                kind: "cancelled",
                instruction: result.instruction,
                runAt: result.runAt,
                ...(result.recurrence === undefined ? {} : { recurrence: result.recurrence }),
              };
            }
            return result;
          }, context);
    switch (outcome.kind) {
      case "cancelled":
        return {
          output: [
            {
              type: "text" as const,
              text: `Cancelled ${scheduleId}: ${JSON.stringify(listedInstruction(outcome.instruction))} will not run${outcome.recurrence === undefined ? "" : " again"}. It was due ${describeDeadline(outcome.runAt, now)}. Nothing further is scheduled.`,
            },
          ],
          details: {
            id: scheduleId,
            cancelled: true,
            runAt: new Date(outcome.runAt).toISOString(),
          } as Record<string, JsonValue>,
        };
      case "stopped":
        return {
          output: [
            {
              type: "text" as const,
              text: `Cancelled ${scheduleId} while it was being carried out: the check already running may finish, and nothing further is scheduled${outcome.successor ? ", including the next occurrence it had already scheduled" : ""}.`,
            },
          ],
          details: { id: scheduleId, cancelled: true, carrying: true } as Record<string, JsonValue>,
        };
      case "already":
        return {
          output: [
            {
              type: "text" as const,
              text: `${scheduleId} was already cancelled: nothing is scheduled under that id.`,
            },
          ],
          details: { id: scheduleId, cancelled: true, already: true } as Record<string, JsonValue>,
        };
      case "ran":
        throw new Error(
          `${scheduleId} already ran: it is not an active schedule here, so there was nothing to cancel.`,
        );
      case "gone":
        throw new Error(
          `${scheduleId} is no longer scheduled: its delivery ended without running, so there was nothing to cancel.`,
        );
      default:
        throw new Error(
          `${scheduleId} is not an active schedule here: check list_schedules for the ids this session holds.`,
        );
    }
  },
};

type ChangeArguments = {
  readonly scheduleId: string;
  readonly delaySeconds?: number;
  readonly at?: string;
  readonly recurrence?: ScheduleRecurrence;
  readonly once?: boolean;
};

const changedResult = (
  changed: {
    readonly from: string;
    readonly id: string;
    readonly instruction: string;
    readonly runAt: number;
    readonly recurrence?: ScheduleRecurrence;
  },
  now: number,
) => {
  const id = changed.id;
  return {
    output: [
      {
        type: "text" as const,
        text: `Moved ${JSON.stringify(listedInstruction(changed.instruction))} to ${describeDeadline(changed.runAt, now)}, ${describeCadence(changed.recurrence)}. A delivery's time is fixed once it is scheduled, so it now has the id ${id} and the one it had (${changed.from}) is cancelled. It will do the same thing when it runs.`,
      },
    ],
    details: {
      id,
      changedFrom: changed.from,
      instruction: changed.instruction,
      runAt: new Date(changed.runAt).toISOString(),
      ...(changed.recurrence === undefined ? {} : { recurrence: changed.recurrence }),
    } as Record<string, JsonValue>,
  };
};

/**
 * Moves one instruction's deadline, and how often it repeats when that is what changed, without losing what it does.
 * The delivery's input is fixed once created, so a change stops the old delivery and creates the new one in the same
 * commit, and says which id carries the instruction from then on.
 */
export const changeScheduleTool: ToolRegistration = {
  name: CHANGE_SCHEDULE_TOOL_NAME,
  description:
    "Move a scheduled instruction to another time, or change how often it repeats, keeping what it will do. Use it when someone says a scheduled thing should happen at a different time, such as 'not 9, make it 10'. A delivery's time is fixed once it is scheduled, so the instruction moves to a new delivery and the answer names the id that now carries it. An instruction being carried out at this moment is refused rather than raced.",
  parameters: obj({
    scheduleId: scheduleIdParameter,
    delaySeconds: opt(
      int({
        minimum: 1,
        maximum: MAX_DELAY_SECONDS,
        description:
          "Run after this many seconds from now. Use for relative times such as 'in 10 minutes'",
      }),
    ),
    at: opt(
      str({
        description:
          "Run at this ISO 8601 date-time with a timezone offset, e.g. 2026-10-01T10:00:00+02:00. Use for absolute times; provide exactly one of delaySeconds or at",
      }),
    ),
    recurrence: opt(
      obj({
        cadence: obj({
          unit: oneOf(["minute", "hour", "day", "week", "month"]),
          interval: int({ minimum: 1, maximum: 10_000 }),
        }),
        timezone: str({
          minLength: 1,
          maxLength: 100,
          description: "IANA timezone, e.g. Europe/Vienna or America/New_York",
        }),
      }),
    ),
    once: opt(
      bool({
        description:
          "true when the instruction stops repeating and runs once at the new time. Omit to keep the cadence it already has",
      }),
    ),
  }),
  replay: "safe",
  execute: async (args: ChangeArguments, api, context) => {
    const now = api.now();
    const id = `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`;
    const stored = (await api.snapshot(ScheduleIntent, api.taskId, context))?.changed;
    if (stored !== undefined) return changedResult({ ...stored, id }, now);
    if (args.once === true && args.recurrence !== undefined) {
      throw new Error("Provide either recurrence or once, not both");
    }
    const recurrence = validateRecurrence(args.recurrence);
    const runAt = resolveRunAt(args, now);
    const outcome: ScheduleChange = await api.commit(async (tx) => {
      const intent = await tx.doc(ScheduleIntent, api.taskId);
      if (intent.changed !== undefined) return intent.changed;
      const result = await changeScheduledInstruction(tx, {
        scheduleId: args.scheduleId,
        id,
        runAt,
        recurrence: args.once === true ? "clear" : (recurrence ?? "keep"),
      });
      if (result.kind === "changed") {
        intent.changed = {
          kind: "changed",
          from: result.from,
          instruction: result.instruction,
          runAt: result.runAt,
          ...(result.recurrence === undefined ? {} : { recurrence: result.recurrence }),
        };
      }
      return result;
    }, context);
    switch (outcome.kind) {
      case "changed":
        return changedResult({ ...outcome, id }, now);
      case "delivering":
        throw new Error(
          `${args.scheduleId} is being carried out right now, so it was not changed: cancel it and schedule the same instruction again at the new time`,
        );
      case "already":
        throw new Error(
          `${args.scheduleId} was cancelled: nothing is scheduled under that id to change`,
        );
      default:
        throw new Error(
          `${args.scheduleId} is not an active schedule here: check list_schedules for the ids this session holds`,
        );
    }
  },
};

export const DEPLOYED_VERSION_TOOL_NAME = "deployed_version";

export const NOTHING_TO_REPORT_TOOL_NAME = "nothing_to_report";

/**
 * Ends the run of a scheduled instruction whose condition to speak did not hold: the check is complete, and no
 * message reaches the conversation — not even briefly. A run ends without a chat answer only through a tool round
 * whose every call asks to terminate, so the silence is structural: the transcript keeps the check's own rows, the
 * history and search keep the run, and a person is never shown a sentence about nothing.
 *
 * The run it may end is the one that carries a scheduled instruction's input: a delivery marks itself active before
 * its input runs, and a busy conversation queues that input behind the turn already running, so an active delivery
 * alone would also end an unrelated person's turn. Every input of the current run must belong to an active delivery.
 */
export const nothingToReportTool: ToolRegistration = {
  name: NOTHING_TO_REPORT_TOOL_NAME,
  description:
    "End the current scheduled instruction's run when its condition to speak does not hold: the check is complete, " +
    "and the person is told nothing. Call it on its own, as the whole of your reply, with no words of your own before " +
    "or after — any text you write is a message a person receives. Use it only while a scheduled instruction " +
    "('Scheduled instruction due now: …') is being carried out, after any work it asked for — such as scheduling a " +
    "recurring successor — is already done.",
  parameters: obj({}),
  replay: "safe",
  execute: async (_args: Record<string, never>, api, context) => {
    const active = (await api.snapshot(ScheduleDeliveries, context))?.active.filter(
      ({ conversationId }) => conversationId === api.conversationId,
    );
    if (active === undefined || active.length === 0) {
      throw new Error(
        "nothing_to_report ends a scheduled instruction's run; no scheduled instruction is being delivered here",
      );
    }
    const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs ?? [];
    const scheduledRun =
      inputs.length > 0 &&
      (await api.commit(async (tx) => {
        // The delivery submits its input under its schedule id, so the run that may end quietly is the one whose
        // every placed input is a scheduled instruction's — never a turn a person's message started or joins.
        for (const submissionId of inputs) {
          const requestId = (await tx.submission(submissionId))?.requestId;
          if (active.every(({ scheduleId }) => scheduleId !== requestId)) return false;
        }
        return true;
      }, context));
    if (scheduledRun !== true) {
      throw new Error(
        "nothing_to_report ends a scheduled instruction's run; the turn that called it is not one",
      );
    }
    return {
      output: [
        {
          type: "text" as const,
          text: "The scheduled instruction is complete; the person is told nothing.",
        },
      ],
      control: { terminate: true },
    };
  },
};

/**
 * Reports the commit the deployed Worker runs: the same tag `/api/sessions` answers with. A build deployed another way
 * has none, and the tool says so rather than inventing one.
 */
export function deployedVersionTool(version: string) {
  return {
    name: DEPLOYED_VERSION_TOOL_NAME,
    description:
      "Report the commit of the deployed Worker that is running this conversation. Use when someone asks which version is deployed.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => ({
      output: [
        {
          type: "text" as const,
          text:
            version === ""
              ? "The deployed Worker reports no commit: it was deployed without a version tag."
              : `The deployed Worker runs commit ${version}.`,
        },
      ],
      details: { commit: version },
    }),
  } satisfies ToolRegistration;
}
