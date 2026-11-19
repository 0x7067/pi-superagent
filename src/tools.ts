import type { Context } from "@earendil-works/chord/context";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  defineDoc,
  LiveDoc,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  DeliverScheduledInstruction,
  nextRecurrenceRunAt,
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

/**
 * How many follow-ups deep a chain of them may go. A scheduled instruction's run may create one follow-up of itself:
 * one instruction that runs once, at its own deadline, so a check that must look again can hand its next look to
 * exactly one later run instead of giving up.
 *
 * The count is bounded because a delivery that schedules freely multiplies work nobody asked for, which is what the
 * rule against free-floating schedules protects. One per run and three in a chain let a monitor look again a few
 * times — enough for "check whether the auto-merge fired, then whether the deploy landed" — and still ends, so a
 * chain reaches a person or stops rather than running forever. The numbers are fixed, not settings: a team that
 * wants a longer watch asks the agent in words, and a person's own instruction starts a new chain at depth 0.
 */
export const MAX_FOLLOW_UP_DEPTH = 3;

const TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/i;

/** The schedule a tool task created, so a safe replay returns it instead of creating another. */
const ScheduleIntent = defineDoc<{ scheduled?: ScheduledInstruction }>({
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

function resolveRunAt({ delaySeconds, at }: ScheduleArguments, now: number): number {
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
 * The one follow-up a scheduled instruction's run may create: a new instruction that runs once, at its own deadline,
 * carrying `from` back to the instruction whose run created it so a chain reads back.
 *
 * Which run this is comes from the run's own inputs, not from the active deliveries alone: a delivery marks itself
 * active before its input is placed, so a person's turn that a scheduled input queues behind has an active delivery
 * too. A run that is not a scheduled instruction's gets `undefined` and meets the ordinary rule instead. Within one,
 * the follow-up is refused with a plain sentence once the run already created one, and once the chain is
 * {@link MAX_FOLLOW_UP_DEPTH} deep, so what a scheduled run may multiply stays fixed.
 */
async function scheduleFollowUp(
  args: ScheduleArguments,
  recurrence: ScheduleRecurrence | undefined,
  now: number,
  api: Pick<ToolExecutionApi, "commit" | "taskId" | "conversationId">,
  context: Context,
): Promise<ScheduledInstruction | undefined> {
  return api.commit(async (tx) => {
    const deliveries = await tx.doc(ScheduleDeliveries);
    const mine = deliveries.active.filter(
      ({ conversationId }) => conversationId === api.conversationId,
    );
    if (mine.length === 0) return undefined;
    const inputs = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs ?? [];
    if (inputs.length === 0) return undefined;
    const requestIds: string[] = [];
    for (const submissionId of inputs) {
      const requestId = (await tx.submission(submissionId))?.requestId;
      if (requestId === undefined) return undefined;
      requestIds.push(requestId);
    }
    // Every input of the run has to be a scheduled instruction's, never one a person's message started or joined.
    if (!requestIds.every((requestId) => mine.some(({ scheduleId }) => scheduleId === requestId))) {
      return undefined;
    }
    const source = mine.find(({ scheduleId }) => requestIds.includes(scheduleId));
    if (source === undefined) return undefined;
    if (recurrence !== undefined) {
      throw new Error(
        "A follow-up runs once, so it has no recurrence; to repeat a scheduled instruction, schedule its recurring successor with sourceScheduleId instead",
      );
    }
    if (source.followUp !== undefined) {
      throw new Error(
        "A scheduled instruction may create one follow-up in its run, and this one already did; end the check rather than scheduling another",
      );
    }
    const followUpDepth = (source.followUpDepth ?? 0) + 1;
    if (followUpDepth > MAX_FOLLOW_UP_DEPTH) {
      throw new Error(
        `A chain of follow-ups may go ${MAX_FOLLOW_UP_DEPTH} deep at most, and this instruction is the last one it allows, so it cannot schedule another; tell the person what the check found instead of looking again`,
      );
    }
    const followUp: ScheduledInstruction = {
      id: `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`,
      conversationId: api.conversationId,
      instruction: args.instruction,
      runAt: resolveRunAt(args, now),
      from: source.scheduleId,
      followUpDepth,
    };
    const intent = await tx.doc(ScheduleIntent, api.taskId);
    if (intent.scheduled !== undefined) return intent.scheduled;
    intent.scheduled = followUp;
    source.followUp = followUp;
    await tx.createTask(DeliverScheduledInstruction, followUp, {
      ownership: { kind: "conversation" },
      conversationId: api.conversationId,
      background: true,
    });
    return followUp;
  }, context);
}

/**
 * Creates a delivery task that sleeps until its deadline. The Harness reports the sleep through `onWake`, so the
 * tool does not touch the Durable Object alarm.
 */
export const scheduleTool: ToolRegistration = {
  name: SCHEDULE_TOOL_NAME,
  description:
    "Schedule an instruction to be delivered to this conversation at a later time. The conversation resumes then with the instruction as its input and carries it out with its normal tools. Use this whenever the user wants something to happen later; scheduling is the complete response to such a request. " +
    "While carrying out a scheduled instruction you may schedule one follow-up of it instead — one instruction that runs once, with its own delaySeconds or at and no sourceScheduleId — so a check can look again later. A follow-up may schedule another, up to three follow-ups deep in a row; each run may create one follow-up, and a second one in the same run is refused.",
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
    let persisted: ScheduledInstruction;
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
      persisted = await api.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        const source = deliveries.active.find(
          (delivery) =>
            delivery.conversationId === api.conversationId &&
            delivery.scheduleId === args.sourceScheduleId,
        );
        if (source === undefined) {
          throw new Error("sourceScheduleId does not identify an active scheduled delivery");
        }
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
    } else {
      const recurrence = validateRecurrence(args.recurrence);
      const followUp = await scheduleFollowUp(args, recurrence, now, api, context);
      if (followUp !== undefined) return scheduleResult(followUp, now);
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
          "schedule may run during a scheduled delivery only to create its recurring successor or a follow-up of itself",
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
    return scheduleResult(persisted, now);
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
    "recurring successor or one follow-up — is already done.",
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
