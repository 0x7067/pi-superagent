import type { Context } from "@earendil-works/chord/context";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  type ConversationId,
  defineDoc,
  type Harness,
  LiveDoc,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  DeliverScheduledInstruction,
  cadenceWords,
  copyRecurrence,
  daysProblem,
  describeScheduled,
  endedDelivery,
  anchorRecurrence,
  firstRunAt,
  type LiveDelivery,
  liveDeliveries,
  nextRecurrenceRunAt,
  PausedSchedules,
  pauseInstruction,
  forgetRoutine,
  removePaused,
  routineOf,
  resumeInstruction,
  type ScheduleRecurrence,
  type ScheduledInstruction,
  scheduledCount,
  ScheduleDeliveries,
  stopDelivery,
} from "./schedule.ts";
import { MAX_PROMPT_CHARACTERS, WEEKDAYS } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { workflowProblem, workflowSource } from "./workflows.ts";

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
 * How many follow-ups one run of a scheduled instruction may create: two, so a check that must look again twice — the
 * auto-merge, then the deploy — hands its next look to a later run instead of being refused mid-run. A run that
 * schedules freely multiplies work nobody asked for, which is what the rule against free-floating schedules protects,
 * so the count is bounded and fixed rather than a setting: a team that wants a longer watch asks the agent in words.
 */
export const MAX_FOLLOW_UPS_PER_RUN = 2;

/**
 * How many follow-ups deep a chain of them may go. Two per run and three in a chain let a monitor look again a few
 * times and still end, so a chain reaches a person or stops rather than running forever. A person's own instruction
 * starts a new chain at depth 0.
 */
export const MAX_FOLLOW_UP_DEPTH = 3;

/**
 * The shortest interval a recurring instruction repeats at, as Grok Bot's routines must be at least five minutes
 * apart: a tighter loop spends a model turn every few minutes on work nobody reads that often.
 */
export const MIN_RECURRENCE_MINUTES = 5;

/**
 * How many instructions one bot — one conversation, the main one or a person's chat — may hold at once, paused ones
 * included, as a Grok Bot owns up to 50 routines.
 */
export const MAX_SCHEDULED_PER_CONVERSATION = 50;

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
  readonly workflow?: string;
};

type DeadlineArguments = { readonly delaySeconds?: number; readonly at?: string };

function resolveRunAt({ delaySeconds, at }: DeadlineArguments, now: number): number {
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
  if (
    recurrence.cadence.unit === "minute" &&
    recurrence.cadence.interval < MIN_RECURRENCE_MINUTES
  ) {
    throw new Error(
      `A recurring instruction repeats at most every ${MIN_RECURRENCE_MINUTES} minutes; ask for an interval of ${MIN_RECURRENCE_MINUTES} minutes or more`,
    );
  }
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat("en", { timeZone: recurrence.timezone }).resolvedOptions()
      .timeZone;
  } catch (error) {
    throw new Error("recurrence.timezone must be a valid IANA timezone", { cause: error });
  }
  const problem = daysProblem(recurrence);
  if (problem !== undefined) throw new Error(problem);
  // A routine's time comes from its deadline (`anchorRecurrence`), never from the call's own recurrence.
  // A routine on chosen days keeps its zone's canonical name, so an alias such as US/Eastern is stored, compared and
  // shown as America/New_York. Any other recurrence keeps the name it was given, as the supervisor has always compared.
  const timezone = recurrence.days === undefined ? recurrence.timezone : canonical;
  const { time: _time, ...copy } = copyRecurrence({ ...recurrence, timezone });
  return copy;
}

/** The recurrence a tool takes: its cadence, its timezone, and the days of the week it may be kept to. */
const recurrenceParameter = () =>
  opt(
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
      days: opt(
        arr(oneOf([...WEEKDAYS]), {
          minItems: 1,
          maxItems: WEEKDAYS.length,
          uniqueItems: true,
          description:
            'Run only on these days of the week, at the local time of its deadline: ["mon","tue","wed","thu","fri"] for weekdays, ["mon","wed","fri"] for named days. Only with cadence {"unit": "day", "interval": 1}; omit for every day',
        }),
      ),
    }),
  );

function copyScheduledInstruction(scheduled: ScheduledInstruction): ScheduledInstruction {
  return {
    id: scheduled.id,
    conversationId: scheduled.conversationId,
    instruction: scheduled.instruction,
    runAt: scheduled.runAt,
    ...(scheduled.recurrence === undefined
      ? {}
      : { recurrence: copyRecurrence(scheduled.recurrence) }),
    ...(scheduled.workflow === undefined ? {} : { workflow: scheduled.workflow }),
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
 * A follow-up a scheduled instruction's run may create: a new instruction that runs once, at its own deadline,
 * carrying `from` back to the instruction whose run created it so a chain reads back.
 *
 * Which run this is comes from the run's own inputs, not from the active deliveries alone: a delivery marks itself
 * active before its input is placed, so a person's turn that a scheduled input queues behind has an active delivery
 * too. A run that is not a scheduled instruction's gets `undefined` and meets the ordinary rule instead. Within one,
 * the follow-up is refused with a plain sentence once the run created {@link MAX_FOLLOW_UPS_PER_RUN} of them, and once
 * the chain is {@link MAX_FOLLOW_UP_DEPTH} deep, so what a scheduled run may multiply stays fixed.
 */
async function scheduleFollowUp(
  args: ScheduleArguments,
  recurrence: ScheduleRecurrence | undefined,
  now: number,
  api: Pick<ToolExecutionApi, "commit" | "taskId" | "conversationId" | "callId">,
  context: Context,
): Promise<ScheduledInstruction | undefined> {
  return api.commit(async (tx) => {
    const deliveries = await tx.doc(ScheduleDeliveries);
    const mine = deliveries.active.filter(
      ({ conversationId }) => conversationId === api.conversationId,
    );
    if (mine.length === 0) return undefined;
    // A routine's workflow runs without a model run: its calls carry the id of the delivery they run for.
    const workflowRun = workflowSource(api.callId);
    const source =
      workflowRun === undefined
        ? await scheduledRunSource(tx, api.conversationId, mine)
        : mine.find(({ scheduleId }) => scheduleId === workflowRun);
    if (source === undefined) return undefined;
    if (recurrence !== undefined) {
      throw new Error(
        "A follow-up runs once, so it has no recurrence; a recurring instruction arms its own next occurrence when it runs",
      );
    }
    const made = source.followUps ?? [];
    if (made.length >= MAX_FOLLOW_UPS_PER_RUN) {
      throw new Error(
        `A scheduled instruction's run may create ${MAX_FOLLOW_UPS_PER_RUN} follow-ups at most, and this one already did; end the check rather than scheduling another`,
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
      // A follow-up the workflow makes runs the workflow again; the model names one for its own follow-up.
      ...(args.workflow !== undefined
        ? { workflow: args.workflow }
        : workflowRun !== undefined && source.workflow !== undefined
          ? { workflow: source.workflow }
          : {}),
    };
    const intent = await tx.doc(ScheduleIntent, api.taskId);
    if (intent.scheduled !== undefined) return intent.scheduled;
    intent.scheduled = followUp;
    source.followUps = [...made, followUp];
    await tx.createTask(DeliverScheduledInstruction, followUp, {
      ownership: { kind: "conversation" },
      conversationId: api.conversationId,
      background: true,
    });
    return followUp;
  }, context);
}

/**
 * The active delivery whose run this is, read from the run's own inputs; undefined when the run is no scheduled
 * instruction's alone.
 */
async function scheduledRunSource<T extends { readonly scheduleId: string }>(
  tx: Tx,
  conversationId: ConversationId,
  mine: readonly T[],
): Promise<T | undefined> {
  const inputs = (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? [];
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
  return mine.find(({ scheduleId }) => requestIds.includes(scheduleId));
}

/**
 * Creates a delivery task that sleeps until its deadline. The Harness reports the sleep through `onWake`, so the
 * tool does not touch the Durable Object alarm.
 */
export const scheduleTool: ToolRegistration = {
  name: SCHEDULE_TOOL_NAME,
  description:
    "Schedule an instruction to be delivered to this conversation at a later time. The conversation resumes then with the instruction as its input and carries it out with its normal tools. Use this whenever the user wants something to happen later; scheduling is the complete response to such a request. A recurring instruction arms its own next occurrence when it runs, so nothing has to be scheduled to keep it going. " +
    'For a routine on chosen days of the week, such as "every weekday at 8:00" or "Mondays, Wednesdays and Fridays at 9", give recurrence.days with a cadence of one day and at set to the first such time; it runs only on those days at that local time, so never guard the weekend in the instruction itself. ' +
    "While carrying out a scheduled instruction you may schedule a follow-up of it instead — one instruction that runs once, with its own delaySeconds or at and no sourceScheduleId — so a check can look again later. A run may create two follow-ups and a chain of them may go three deep; a further one is refused, because work nobody asked for must not multiply.",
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
    recurrence: recurrenceParameter(),
    sourceScheduleId: opt(
      str({
        description:
          "Not needed to keep a recurring instruction going: it arms its own next occurrence when it runs. Naming a delivery whose next occurrence is already armed returns that occurrence instead of creating another; omit delaySeconds, at and recurrence because the source determines them",
      }),
    ),
    workflow: opt(
      str({
        maxLength: 48,
        description:
          "A skill whose workflow.js runs first when it is due, without you; what it returns becomes the instruction's input, and nothing means no run. " +
          "skills/<skill>/workflow.js is a Code Mode script body: input is { routine, run }, store() keeps state between runs, and it may call only tools that read and schedule for a follow-up of its routine",
      }),
    ),
  }),
  replay: "safe",
  execute: async (args: ScheduleArguments, api, context) => {
    const existing = (await api.snapshot(ScheduleIntent, api.taskId, context))?.scheduled;
    if (existing !== undefined) return scheduleResult(existing, api.now());
    const problem = args.workflow === undefined ? undefined : workflowProblem(args.workflow);
    if (problem !== undefined) throw new Error(problem);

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
        const sourceRecurrence: ScheduleRecurrence = copyRecurrence(source.recurrence);
        const scheduled: ScheduledInstruction = {
          id: `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`,
          conversationId: api.conversationId,
          instruction: source.instruction,
          runAt: nextRecurrenceRunAt(source.runAt, sourceRecurrence, now),
          recurrence: sourceRecurrence,
          routine: source.routine ?? source.scheduleId,
          ...(source.workflow === undefined ? {} : { workflow: source.workflow }),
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
      const asked = validateRecurrence(args.recurrence);
      const followUp = await scheduleFollowUp(args, asked, now, api, context);
      if (followUp !== undefined) return scheduleResult(followUp, now);
      if (workflowSource(api.callId) !== undefined)
        throw new Error("A workflow may schedule only a follow-up of the routine it runs for");
      const deadline = resolveRunAt(args, now);
      // A routine on chosen days keeps the local time of the deadline asked for, and first runs on one of its days.
      const recurrence = anchorRecurrence(asked, deadline);
      const requested: ScheduledInstruction = {
        id: `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`,
        conversationId: api.conversationId,
        instruction: args.instruction,
        runAt: firstRunAt(deadline, recurrence),
        ...(recurrence === undefined ? {} : { recurrence }),
        ...(args.workflow === undefined ? {} : { workflow: args.workflow }),
      };
      const deliveries = await api.snapshot(ScheduleDeliveries, context);
      if (
        deliveries?.active.some(({ conversationId }) => conversationId === api.conversationId) ===
        true
      ) {
        throw new Error(
          "schedule may run during a scheduled delivery only to create a follow-up of itself",
        );
      }
      persisted = await api.commit(async (tx) => {
        const intent = await tx.doc(ScheduleIntent, api.taskId);
        if (intent.scheduled !== undefined) return intent.scheduled;
        if ((await scheduledCount(tx, api.conversationId)) >= MAX_SCHEDULED_PER_CONVERSATION) {
          throw new Error(
            `This conversation already holds ${MAX_SCHEDULED_PER_CONVERSATION} scheduled instructions, the most one may; cancel one it no longer needs before scheduling another`,
          );
        }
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

export const LIST_SCHEDULES_TOOL_NAME = "list_schedules";

/** Every instruction waiting in this conversation, with the id a cancellation or a change takes. */
export const listSchedulesTool: ToolRegistration = {
  name: LIST_SCHEDULES_TOOL_NAME,
  description:
    "List this conversation's scheduled instructions: the id cancel_schedule, change_schedule, pause_schedule and resume_schedule take, what each will do, when it is next due, whether it repeats and whether it is paused. Use it when someone asks what is scheduled, or to find an id before changing one.",
  parameters: obj({}),
  replay: "safe",
  execute: async (_args: Record<string, never>, api, context) => {
    const now = api.now();
    const [waiting, paused] = await api.commit(async (tx) => {
      // A plain copy: the draft is settled when the commit returns.
      const held: ScheduledInstruction[] = JSON.parse(
        JSON.stringify(
          (await tx.doc(PausedSchedules)).paused.filter(
            ({ conversationId }) => conversationId === api.conversationId,
          ),
        ),
      );
      const live = (await liveDeliveries(tx, api.conversationId))
        .filter(({ delivering, cancelled }) => !delivering && !cancelled)
        .map(({ instruction }) => instruction)
        .filter(({ id }) => !held.some((each) => each.id === id));
      return [live, held] as const;
    }, context);
    const pausedIds = new Set(paused.map(({ id }) => id));
    const ordered = [...waiting, ...paused].sort(
      (left, right) => left.runAt - right.runAt || left.id.localeCompare(right.id),
    );
    const lines = ordered.map((instruction) =>
      pausedIds.has(instruction.id)
        ? `- ${instruction.id}: ${JSON.stringify(instruction.instruction)} — ${cadenceWords(instruction.recurrence)}, paused.`
        : `- ${describeScheduled(instruction, now)}.`,
    );
    return {
      output: [
        {
          type: "text" as const,
          text:
            ordered.length === 0
              ? "Nothing is scheduled in this conversation."
              : `${ordered.length === 1 ? "One instruction is" : `${ordered.length} instructions are`} scheduled in this conversation:\n${lines.join("\n")}`,
        },
      ],
      details: {
        scheduled: ordered.map((instruction) => ({
          id: instruction.id,
          instruction: instruction.instruction,
          runAt: new Date(instruction.runAt).toISOString(),
          ...(instruction.recurrence === undefined ? {} : { recurrence: instruction.recurrence }),
          ...(pausedIds.has(instruction.id) ? { paused: true } : {}),
        })),
      },
    };
  },
};

export const CANCEL_SCHEDULE_TOOL_NAME = "cancel_schedule";
export const CHANGE_SCHEDULE_TOOL_NAME = "change_schedule";

/**
 * The session's open Harness, which only its host holds: a tool's own transaction cannot end another task, so the
 * tools that stop or move a delivery ask the session for it.
 */
export type HarnessAccess = () => Harness | undefined;

/** The live delivery of that instruction id, as a cancel or a change acts on it; a cancelled one is gone. */
const liveInstruction = (
  tx: Tx,
  conversationId: ConversationId,
  id: string,
): Promise<LiveDelivery | undefined> =>
  liveDeliveries(tx, conversationId).then((live) =>
    live.find(({ instruction, cancelled }) => instruction.id === id && !cancelled),
  );

/** How that id ended, counting a delivery already abort-marked and on its way out as cancelled. */
const endedInstruction = async (
  tx: Tx,
  conversationId: ConversationId,
  id: string,
): Promise<"aborted" | "completed" | "failed" | undefined> => {
  const live = await liveDeliveries(tx, conversationId);
  if (live.some((each) => each.cancelled && each.instruction.id === id)) return "aborted";
  return endedDelivery(tx, conversationId, id);
};

/** Why an id names no live instruction: already cancelled, already run, or never one here. */
const endedError = (id: string, ended: "aborted" | "completed" | "failed" | undefined): Error =>
  ended === "completed"
    ? new Error(`${JSON.stringify(id)} already ran, so it is no longer scheduled`)
    : new Error(
        `${JSON.stringify(id)} names no scheduled instruction in this conversation; call ${LIST_SCHEDULES_TOOL_NAME} for the ids that are scheduled`,
      );

/** Stops one instruction for good: a recurring one gets no further occurrence. */
export const createCancelScheduleTool = (harness: HarnessAccess): ToolRegistration => ({
  name: CANCEL_SCHEDULE_TOOL_NAME,
  description:
    "Cancel one of this conversation's scheduled instructions by the id schedule or list_schedules reports, so it never runs again and a recurring one stops for good. Cancelling one that is being delivered now stops its chain; the current run may finish. It refuses an id that is not scheduled, and says so when it was already cancelled.",
  parameters: obj({
    id: str({
      minLength: 1,
      maxLength: 200,
      description: "The schedule id to cancel, such as schedule:12",
    }),
  }),
  replay: "safe",
  execute: async ({ id }, api, context) => {
    const session = harness();
    if (session === undefined) throw new Error("This session has no Harness to cancel with");
    // A paused instruction is cancelled by dropping it from the paused ones; a delivery of it still waiting ends below.
    const [wasPaused, found] = await api.commit(async (tx) => {
      const unpaused = removePaused(await tx.doc(PausedSchedules), id, api.conversationId);
      const live = await liveInstruction(tx, api.conversationId, id);
      // The routine ends, and its run history with it.
      const cancelled = live?.instruction ?? unpaused;
      if (cancelled !== undefined) await forgetRoutine(tx, cancelled);
      return [unpaused !== undefined, live] as const;
    }, context);
    if (found === undefined && wasPaused) {
      return {
        output: [
          {
            type: "text" as const,
            text: `Cancelled ${JSON.stringify(id)}. It will not run again.`,
          },
        ],
        details: { id, cancelled: true, delivering: false },
      };
    }
    if (found === undefined) {
      const ended = await api.commit(
        async (tx) => endedInstruction(tx, api.conversationId, id),
        context,
      );
      // Cancelling twice is not a failure: nothing is scheduled under that id, which is what was asked for.
      if (ended !== "aborted") throw endedError(id, ended);
      return {
        output: [
          {
            type: "text" as const,
            text: `${JSON.stringify(id)} was already cancelled; nothing is scheduled under it.`,
          },
        ],
        details: { id, cancelled: false, delivering: false },
      };
    }
    // Already delivering and no longer active: an earlier call stopped its chain and this one only arrives again.
    if (found.delivering && !found.active) {
      return {
        output: [
          {
            type: "text" as const,
            text: `${JSON.stringify(id)} was already cancelled; the delivery running now is the last`,
          },
        ],
        details: { id, cancelled: false, delivering: true },
      };
    }
    await stopDelivery(session, found, context);
    return {
      output: [
        {
          type: "text" as const,
          text: found.delivering
            ? `Cancelled ${JSON.stringify(id)}. The delivery running now may finish, and nothing follows it.`
            : `Cancelled ${JSON.stringify(id)}. It will not run again.`,
        },
      ],
      details: { id, cancelled: true, delivering: found.delivering },
    };
  },
});

type ChangeArguments = {
  readonly id: string;
  readonly delaySeconds?: number;
  readonly at?: string;
  readonly recurrence?: ScheduleRecurrence;
};

const changeResult = (scheduled: ScheduledInstruction, now: number) => ({
  output: [
    {
      type: "text" as const,
      text: `Changed. ${describeScheduled(scheduled, now)}. It runs under that id from now on.`,
    },
  ],
  details: {
    id: scheduled.id,
    instruction: scheduled.instruction,
    runAt: new Date(scheduled.runAt).toISOString(),
    ...(scheduled.recurrence === undefined ? {} : { recurrence: scheduled.recurrence }),
  },
});

/** Moves one instruction's deadline or recurrence, keeping its words. */
export const createChangeScheduleTool = (harness: HarnessAccess): ToolRegistration => ({
  name: CHANGE_SCHEDULE_TOOL_NAME,
  description:
    "Change when one of this conversation's scheduled instructions runs next, or how often it repeats, without rewriting what it does. Give the new deadline as at or delaySeconds, or the new recurrence, or both. It refuses a deadline in the past and an instruction being delivered right now, and reports the id the instruction runs under afterwards.",
  parameters: obj({
    id: str({
      minLength: 1,
      maxLength: 200,
      description: "The schedule id to change, such as schedule:12",
    }),
    delaySeconds: opt(
      int({
        minimum: 1,
        maximum: MAX_DELAY_SECONDS,
        description: "Run again after this many seconds from now, for a relative time",
      }),
    ),
    at: opt(
      str({
        description:
          "Run again at this ISO 8601 date-time with a timezone offset, such as 2026-10-01T10:00:00+02:00",
      }),
    ),
    recurrence: recurrenceParameter(),
  }),
  replay: "safe",
  execute: async (args: ChangeArguments, api, context) => {
    const session = harness();
    if (session === undefined)
      throw new Error("This session has no Harness to change a schedule with");
    // The id this change gives the instruction: the tool call's own task, so a rerun finds what it made and starts no
    // second delivery.
    const changedId = `${HOST_REQUEST_PREFIX.schedule}${api.taskId}`;
    const [found, made] = await api.commit(async (tx) => {
      const live = await liveDeliveries(tx, api.conversationId);
      return [
        live.find(({ instruction }) => instruction.id === args.id),
        live.find(({ instruction }) => instruction.id === changedId),
      ] as const;
    }, context);
    if (found === undefined) {
      // A rerun after the change was made finds the new delivery under the id this call gave it.
      if (made !== undefined) return changeResult(made.instruction, api.now());
      const ended = await api.commit(
        async (tx) => endedInstruction(tx, api.conversationId, args.id),
        context,
      );
      throw endedError(args.id, ended);
    }
    if (args.delaySeconds !== undefined && args.at !== undefined) {
      throw new Error("Provide at most one of delaySeconds or at");
    }
    if (args.delaySeconds === undefined && args.at === undefined && args.recurrence === undefined) {
      throw new Error(
        "Provide the new deadline as at or delaySeconds, the new recurrence, or both",
      );
    }
    if (found.delivering) {
      throw new Error(
        `${JSON.stringify(args.id)} is being delivered right now; change it once that delivery finishes`,
      );
    }
    const paused = await api.snapshot(PausedSchedules, context);
    if (paused?.paused.some(({ id }) => id === args.id) === true) {
      throw new Error(
        `${JSON.stringify(args.id)} is paused; resume it with ${RESUME_SCHEDULE_TOOL_NAME} before changing when it runs`,
      );
    }
    const previous = found.instruction.recurrence;
    // A change of deadline alone keeps the cadence the instruction already had.
    const cadence = args.recurrence === undefined ? previous : validateRecurrence(args.recurrence);
    const now = api.now();
    const moved = args.delaySeconds !== undefined || args.at !== undefined;
    const deadline = moved ? resolveRunAt(args, now) : found.instruction.runAt;
    // A routine on chosen days runs at the local time of a new deadline; without one it keeps the time it had.
    let recurrence: ScheduleRecurrence | undefined;
    if (cadence !== undefined) {
      const { time: _time, ...untimed } = cadence;
      const kept = moved ? undefined : previous?.time;
      recurrence = anchorRecurrence(
        kept === undefined ? untimed : { ...untimed, time: kept },
        deadline,
      );
    }
    // A routine on chosen days next runs on one of them at its own time, in its timezone as changed.
    const runAt = firstRunAt(deadline, recurrence, now);
    if (runAt <= now) throw new Error("the new deadline must be in the future");
    // A change moves the routine to a new id; its history stays under the routine's own.
    const scheduled: ScheduledInstruction = {
      id: changedId,
      conversationId: api.conversationId,
      instruction: found.instruction.instruction,
      runAt,
      ...(recurrence === undefined ? {} : { recurrence }),
      routine: routineOf(found.instruction),
      ...(found.instruction.workflow === undefined ? {} : { workflow: found.instruction.workflow }),
    };
    // The new delivery first, then the old one ends: a rerun after a crash finds both and finishes the same way,
    // rather than leaving the instruction unscheduled.
    if (made === undefined) {
      await api.commit(async (tx) => {
        const taken = await liveInstruction(tx, api.conversationId, changedId);
        if (taken !== undefined) return;
        await tx.createTask(DeliverScheduledInstruction, scheduled, {
          ownership: { kind: "conversation" },
          conversationId: api.conversationId,
          background: true,
        });
      }, context);
    }
    const stillWaiting = await api.commit(
      async (tx) => liveInstruction(tx, api.conversationId, args.id),
      context,
    );
    if (stillWaiting !== undefined && !stillWaiting.delivering) {
      await session.abortTask(stillWaiting.taskId, context);
    }
    return changeResult(scheduled, now);
  },
});

export const PAUSE_SCHEDULE_TOOL_NAME = "pause_schedule";
export const RESUME_SCHEDULE_TOOL_NAME = "resume_schedule";

/** Pauses one instruction so it does not run until resumed, keeping its words and its cadence. */
export const pauseScheduleTool: ToolRegistration = {
  name: PAUSE_SCHEDULE_TOOL_NAME,
  description:
    "Pause one of this conversation's scheduled instructions by the id list_schedules reports, so it does not run until resume_schedule resumes it; its words and cadence are kept. Pausing a recurring instruction that is running right now pauses its next occurrence; the current run may finish.",
  parameters: obj({
    id: str({
      minLength: 1,
      maxLength: 200,
      description: "The schedule id to pause, such as schedule:12",
    }),
  }),
  replay: "safe",
  execute: async ({ id }: { id: string }, api, context) => {
    const outcome = await api.commit((tx) => pauseInstruction(tx, id, api.conversationId), context);
    if (outcome.kind === "missing") {
      const ended = await api.commit(
        async (tx) => endedInstruction(tx, api.conversationId, id),
        context,
      );
      throw endedError(id, ended);
    }
    if (outcome.kind === "running-once") {
      throw new Error(
        `${JSON.stringify(id)} is running right now and does not repeat, so there is nothing left to pause`,
      );
    }
    const name = JSON.stringify(outcome.instruction.id);
    return {
      output: [
        {
          type: "text" as const,
          text:
            outcome.kind === "already"
              ? `${name} was already paused; it runs again once resumed.`
              : `Paused ${name}. It does not run until resumed.`,
        },
      ],
      details: { id: outcome.instruction.id, paused: true },
    };
  },
};

/** Resumes one paused instruction: a recurring one at its next occurrence after now, a one-off that is due at once. */
export const resumeScheduleTool: ToolRegistration = {
  name: RESUME_SCHEDULE_TOOL_NAME,
  description:
    "Resume one of this conversation's paused scheduled instructions by its id. A recurring instruction runs again at its next occurrence after now, skipping the ones it missed; a one-off instruction whose time passed while paused runs at once.",
  parameters: obj({
    id: str({
      minLength: 1,
      maxLength: 200,
      description: "The schedule id to resume, such as schedule:12",
    }),
  }),
  replay: "safe",
  execute: async ({ id }: { id: string }, api, context) => {
    const now = api.now();
    const outcome = await api.commit(
      (tx) => resumeInstruction(tx, id, now, api.conversationId),
      context,
    );
    if (outcome.kind === "missing") {
      const ended = await api.commit(
        async (tx) => endedInstruction(tx, api.conversationId, id),
        context,
      );
      throw endedError(id, ended);
    }
    return {
      output: [
        {
          type: "text" as const,
          text:
            outcome.kind === "not-paused"
              ? `${JSON.stringify(id)} is not paused. ${describeScheduled(outcome.instruction, now)}.`
              : `Resumed. ${describeScheduled(outcome.instruction, now)}.`,
        },
      ],
      details: {
        id: outcome.instruction.id,
        runAt: new Date(outcome.instruction.runAt).toISOString(),
        paused: false,
      },
    };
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
    "or after, and no reply. Use it only while a scheduled instruction " +
    "('Scheduled instruction due now: …') is being carried out, after any work it asked for — such as a follow-up " +
    "that looks again — is already done.",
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
