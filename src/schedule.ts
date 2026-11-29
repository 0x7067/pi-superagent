import type { Context } from "@earendil-works/chord/context";
import {
  type CommitChange,
  type ConversationId,
  type Cursor,
  defineDoc,
  defineDocFamily,
  defineTask,
  type Harness,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  daysEvery,
  daysPhrase,
  formatScheduledInstruction,
  isWeekdays,
  MAX_SCHEDULED_RUNS,
  type ScheduledRun,
  type ScheduledRunOutcome,
  type ScheduledSummary,
  TASK_KIND,
  type Weekday,
  WEEKDAYS,
} from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { waitForSubmissionCheckpoint } from "@earendil-works/pi-durable";
import { runWorkflow, type WorkGateHooks, workGate, type WorkflowOutcome } from "./workflows.ts";

export type ScheduleCadence = {
  readonly unit: "minute" | "hour" | "day" | "week" | "month";
  readonly interval: number;
};

export type ScheduleRecurrence = {
  readonly cadence: ScheduleCadence;
  /** IANA timezone used to interpret calendar recurrence, including daylight-saving transitions. */
  readonly timezone: string;
  /**
   * The days of the week it runs on, Monday first, at {@link time}: only with a cadence of one day. Absent: every
   * occurrence the cadence gives, as every recurrence stored before days existed.
   */
  readonly days?: Weekday[];
  /**
   * With `days`: the local wall-clock time each run is due at, `HH:MM`, taken from the first deadline when it is
   * scheduled. Every run is placed at it, so a run a daylight-saving gap moved does not move the ones after it.
   */
  readonly time?: string;
};

const WALL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Why a recurrence's days cannot be kept, in words the model can act on, or `undefined` when they can: a non-empty
 * list of distinct days of the week, on a cadence of one day.
 */
export function daysProblem(recurrence: ScheduleRecurrence): string | undefined {
  const { days, cadence } = recurrence;
  if (days === undefined) return undefined;
  if (!isWeekdays(days)) {
    return `recurrence.days must list at least one of ${WEEKDAYS.join(", ")}, each once`;
  }
  if (recurrence.time !== undefined && !WALL_TIME.test(recurrence.time)) {
    return "recurrence.time must be a local time such as 08:00";
  }
  if (cadence.unit !== "day" || cadence.interval !== 1) {
    return (
      'recurrence.days names the days it runs on, so it needs cadence {"unit": "day", "interval": 1}; drop days to repeat every ' +
      `${cadence.interval} ${cadence.unit}${cadence.interval === 1 ? "" : "s"}, or schedule one weekly instruction per day for a longer cycle`
    );
  }
  return undefined;
}

/** A plain copy of a recurrence, its days Monday first; absent days stay absent, and a time goes only with days. */
export const copyRecurrence = (recurrence: ScheduleRecurrence): ScheduleRecurrence => ({
  cadence: { unit: recurrence.cadence.unit, interval: recurrence.cadence.interval },
  timezone: recurrence.timezone,
  ...(recurrence.days === undefined
    ? {}
    : { days: WEEKDAYS.filter((day) => recurrence.days!.includes(day)) }),
  ...(recurrence.days === undefined || recurrence.time === undefined
    ? {}
    : { time: recurrence.time }),
});

/**
 * A recurrence on chosen days fixed to the local time of `runAt`, its first deadline, unless it already has one; any
 * other recurrence as it is.
 */
export function anchorRecurrence<R extends ScheduleRecurrence | undefined>(
  recurrence: R,
  runAt: number,
): R {
  if (recurrence?.days === undefined || recurrence.time !== undefined) return recurrence;
  return { ...recurrence, time: wallTimeOf(localDateTime(runAt, recurrence.timezone)) };
}

/** Durable input of one scheduled delivery. */
export type ScheduledInstruction = {
  readonly id: string;
  readonly conversationId: ConversationId;
  readonly instruction: string;
  /** Unix timestamp in milliseconds. */
  readonly runAt: number;
  readonly recurrence?: ScheduleRecurrence;
  /**
   * Set on a follow-up and on a recurring instruction's next occurrence: the id of the scheduled instruction whose run
   * created it, so a chain reads back and a look can tell whether a chain carried on.
   */
  readonly from?: string;
  /** Set on a follow-up: how many follow-ups deep it is. Absent on an instruction a person scheduled: depth 0. */
  readonly followUpDepth?: number;
  /**
   * Set on every occurrence but a routine's first, and on a changed instruction: the routine's stable id, which its
   * run history is kept under while each occurrence's `id` changes. Absent: the instruction's own id is its routine's.
   */
  readonly routine?: string;
  /** A person asked to run this routine once without advancing its schedule. */
  readonly trial?: true;
  /**
   * The skill whose workflow runs when it is due, before any model turn: what the workflow returns becomes the input,
   * and nothing means no input at all (src/workflows.ts). Absent: the instruction is the input, as it always was.
   */
  readonly workflow?: string;
};

/** The id of the routine an instruction is an occurrence of: stable across its runs, changes and a pause. */
export const routineOf = (instruction: Pick<ScheduledInstruction, "id" | "routine">): string =>
  instruction.routine ?? instruction.id;

type DeliveryState = { phase: "wait" } | { phase: "mark" } | { phase: "deliver" };

/**
 * What an extension tells a delivery that is due. `due` answers whether the session may start the run's paid turn
 * now: `undefined` to run, or until when to wait before it asks again, as the session's other own work waits on
 * `SpendWatch.work()`.
 */
export type ScheduledDeliveryHooks = WorkGateHooks;

/** The longest failure reason a run keeps: a provider's error can be a page long. */
const RUN_REASON_CHARS = 200;

const shorten = (text: string): string =>
  text.length > RUN_REASON_CHARS ? `${text.slice(0, RUN_REASON_CHARS - 1)}…` : text;

/** Why an unanswered instruction failed: the engine's detail, such as the provider's error, else its reason code. */
const failureReason = (settled: { readonly reason?: string; readonly detail?: unknown }): string =>
  shorten(
    typeof settled.detail === "string" && settled.detail !== ""
      ? settled.detail
      : (settled.reason ?? ""),
  );

/** The reason a delivery that woke while its instruction was paused ends with: it never ran. */
const PAUSED_REASON = "paused";

type LocalDateTime = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const localFormatters = new Map<string, Intl.DateTimeFormat>();

const localFormatter = (timezone: string): Intl.DateTimeFormat => {
  let formatter = localFormatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA-u-ca-iso8601-nu-latn", {
      timeZone: timezone,
      calendar: "iso8601",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    localFormatters.set(timezone, formatter);
  }
  return formatter;
};

const localDateTime = (timestamp: number, timezone: string): LocalDateTime => {
  const fields = Object.fromEntries(
    localFormatter(timezone)
      .formatToParts(timestamp)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)]),
  );
  return {
    year: fields.year!,
    month: fields.month!,
    day: fields.day!,
    hour: fields.hour!,
    minute: fields.minute!,
    second: fields.second!,
    millisecond: ((timestamp % 1_000) + 1_000) % 1_000,
  };
};

const localEpoch = (value: LocalDateTime): number =>
  Date.UTC(
    value.year,
    value.month - 1,
    value.day,
    value.hour,
    value.minute,
    value.second,
    value.millisecond,
  );

const sameLocalDateTime = (left: LocalDateTime, right: LocalDateTime): boolean =>
  left.year === right.year &&
  left.month === right.month &&
  left.day === right.day &&
  left.hour === right.hour &&
  left.minute === right.minute &&
  left.second === right.second &&
  left.millisecond === right.millisecond;

/** Resolve a local wall-clock time using Temporal-compatible DST disambiguation. */
const localDateTimeToEpoch = (value: LocalDateTime, timezone: string): number => {
  const target = localEpoch(value);
  const offsets = new Set<number>();
  for (const distance of [-2 * DAY_MS, -DAY_MS, 0, DAY_MS, 2 * DAY_MS]) {
    const sample = target + distance;
    offsets.add(localEpoch(localDateTime(sample, timezone)) - sample);
  }
  const candidates = [...offsets].map((offset) => target - offset);
  const exact = candidates
    .filter((candidate) => sameLocalDateTime(localDateTime(candidate, timezone), value))
    .sort((left, right) => left - right);
  if (exact.length > 0) return exact[0]!;

  // A skipped spring-forward time moves ahead by the size of the timezone gap.
  const shifted = candidates
    .map((candidate) => ({
      candidate,
      wallClockDelta: localEpoch(localDateTime(candidate, timezone)) - target,
    }))
    .filter(({ wallClockDelta }) => wallClockDelta > 0)
    .sort(
      (left, right) =>
        left.wallClockDelta - right.wallClockDelta || left.candidate - right.candidate,
    );
  if (shifted.length === 0) {
    throw new Error(`Cannot resolve local recurrence deadline in ${timezone}`);
  }
  return shifted[0]!.candidate;
};

const addDays = (value: LocalDateTime, days: number): LocalDateTime => {
  const date = new Date(
    Date.UTC(
      value.year,
      value.month - 1,
      value.day + days,
      value.hour,
      value.minute,
      value.second,
      value.millisecond,
    ),
  );
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    millisecond: date.getUTCMilliseconds(),
  };
};

/** A local time as `HH:MM`. */
const wallTimeOf = (value: LocalDateTime): string =>
  `${String(value.hour).padStart(2, "0")}:${String(value.minute).padStart(2, "0")}`;

/** The day of the week a local date falls on. */
const weekdayOf = (value: LocalDateTime): Weekday =>
  WEEKDAYS[(new Date(Date.UTC(value.year, value.month - 1, value.day)).getUTCDay() + 6) % 7]!;

const addMonths = (value: LocalDateTime, months: number): LocalDateTime => {
  const monthIndex = value.year * 12 + value.month - 1 + months;
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { ...value, year, month, day: Math.min(value.day, lastDay) };
};

/** First recurrence deadline after `now`, advanced from the previous scheduled deadline. */
export function nextRecurrenceRunAt(
  previousRunAt: number,
  recurrence: ScheduleRecurrence,
  now: number,
): number {
  const { interval, unit } = recurrence.cadence;
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw new Error("recurrence cadence interval must be a positive integer");
  }
  if (unit === "minute" || unit === "hour") {
    const duration = interval * (unit === "minute" ? MINUTE_MS : HOUR_MS);
    const occurrences = Math.max(1, Math.floor((now - previousRunAt) / duration) + 1);
    const next = previousRunAt + occurrences * duration;
    if (!Number.isSafeInteger(next))
      throw new Error("recurrence deadline is outside the safe range");
    return next;
  }

  const { days } = recurrence;
  if (days !== undefined) {
    // A routine on chosen days: each listed date after the previous deadline's, at the routine's own time rather than
    // the previous deadline's, which a daylight-saving gap may have moved.
    const [hour, minute] = (
      recurrence.time ?? wallTimeOf(localDateTime(previousRunAt, recurrence.timezone))
    )
      .split(":")
      .map(Number);
    let date = localDateTime(previousRunAt, recurrence.timezone);
    for (let attempts = 0; attempts < 1_000_000; attempts++) {
      date = addDays(date, 1);
      if (!days.includes(weekdayOf(date))) continue;
      const next = localDateTimeToEpoch(
        { ...date, hour: hour!, minute: minute!, second: 0, millisecond: 0 },
        recurrence.timezone,
      );
      if (next > now) return next;
    }
    throw new Error("recurrence deadline search exceeded its safety limit");
  }
  let local = localDateTime(previousRunAt, recurrence.timezone);
  for (let attempts = 0; attempts < 1_000_000; attempts++) {
    local =
      unit === "month"
        ? addMonths(local, interval)
        : addDays(local, interval * (unit === "week" ? 7 : 1));
    const next = localDateTimeToEpoch(local, recurrence.timezone);
    if (next > now) return next;
    // Continue from the resolved instant so catch-up follows the same sequence as materialized runs.
    local = localDateTime(next, recurrence.timezone);
  }
  throw new Error("recurrence deadline search exceeded its safety limit");
}

/**
 * A recurring instruction's first deadline. For a routine on chosen days it is the routine's own time on `runAt`'s local
 * date when that date is listed, else on the next listed date: a routine for weekdays asked for on a Saturday first runs
 * on Monday, and one whose timezone changed runs at its time in the new zone. With `now`, a deadline that placing moved
 * to now or before is the next occurrence after now. Any other recurrence's deadline is `runAt` itself.
 */
export function firstRunAt(
  runAt: number,
  recurrence: ScheduleRecurrence | undefined,
  now?: number,
): number {
  if (recurrence?.days === undefined) return runAt;
  const local = localDateTime(runAt, recurrence.timezone);
  const time = recurrence.time ?? wallTimeOf(local);
  let placed = runAt;
  if (!recurrence.days.includes(weekdayOf(local))) {
    placed = nextRecurrenceRunAt(runAt, recurrence, runAt);
  } else if (wallTimeOf(local) !== time) {
    const [hour, minute] = time.split(":").map(Number);
    placed = localDateTimeToEpoch(
      { ...local, hour: hour!, minute: minute!, second: 0, millisecond: 0 },
      recurrence.timezone,
    );
  }
  return now !== undefined && placed <= now ? nextRecurrenceRunAt(placed, recurrence, now) : placed;
}

/**
 * When a recurring instruction runs, as the supervisor tells two jobs apart: its cadence in its timezone, and for a
 * routine on chosen days also its local time, so the same words at 08:00 and at 18:00 on the same days are two jobs.
 */
export function recurrenceWhen(recurrence: ScheduleRecurrence, runAt: number): string {
  const time =
    recurrence.days === undefined
      ? ""
      : ` at ${recurrence.time ?? wallTimeOf(localDateTime(runAt, recurrence.timezone))}`;
  return `${cadenceWords(recurrence)}${time} ${recurrence.timezone}`;
}

/** The deliveries as version 1 stored them: the one follow-up a run could create, in one field. */
type ScheduleDeliveriesV1 = {
  active: Array<{
    scheduleId: string;
    conversationId: ConversationId;
    instruction: string;
    runAt: number;
    recurrence?: ScheduleRecurrence;
    successor?: ScheduledInstruction;
    followUp?: ScheduledInstruction;
    followUpDepth?: number;
  }>;
};

type ScheduleDeliveriesState = {
  active: Array<{
    scheduleId: string;
    conversationId: ConversationId;
    instruction: string;
    runAt: number;
    recurrence?: ScheduleRecurrence;
    /** The routine this delivery is an occurrence of, when it is not its first: its successor keeps it. */
    routine?: string;
    /** The next occurrence a recurring instruction armed when this one started, so a replay arms it once. */
    successor?: ScheduledInstruction;
    /** The follow-ups this delivery's run created, so a run cannot multiply its own work. */
    followUps?: ScheduledInstruction[];
    /** How many follow-ups deep this delivery's instruction is; absent at depth 0, the instruction a person scheduled. */
    followUpDepth?: number;
    /** The skill whose workflow this delivery runs: its successor and a follow-up its workflow makes keep it. */
    workflow?: string;
  }>;
};

/** Deliveries currently running, so `schedule` can reject accidental recursion. */
export const ScheduleDeliveries = defineDoc<ScheduleDeliveriesState>({
  kind: "app.schedule-deliveries",
  version: 2,
  // Version 2 lets a run create two follow-ups, so the single follow-up version 1 kept becomes the first of a list.
  migrate: (value): ScheduleDeliveriesState => {
    const stored = value as unknown as ScheduleDeliveriesV1;
    return {
      active: stored.active.map(({ followUp, ...entry }) => ({
        ...entry,
        ...(followUp === undefined ? {} : { followUps: [followUp] }),
      })),
    };
  },
  scope: "session",
  initial: () => ({ active: [] }),
  // Changed by every delivery for the life of the session: store a small base whenever none is active, as the
  // built-in inbox does, so replay stays short.
  checkpointWhen: (value) => value.active.length === 0,
});

/**
 * The instructions a person or the agent paused, as they stood when paused. A paused instruction's waiting delivery is
 * left alone: if it wakes while paused it ends without running and arms nothing, and resuming starts a delivery again
 * under the same id. So a pause is one commit, and no wake can slip between a pause and its effect.
 */
export const PausedSchedules = defineDoc<{ paused: ScheduledInstruction[] }>({
  kind: "app.schedule-paused",
  version: 1,
  scope: "session",
  initial: () => ({ paused: [] }),
  checkpointWhen: (value) => value.paused.length === 0,
});

/**
 * The stop takes effect before the Harness can mark a due occurrence for abort.
 * A started task also keeps the decision until it ends, after its active entry is gone.
 */
const ScheduleCancellation = defineDoc<{ requested: boolean; finishHistory?: true }>({
  kind: "app.schedule-cancellation",
  version: 1,
  scope: "task",
  initial: () => ({ requested: false }),
  checkpointWhen: () => false,
});

type StoredRun = {
  id: string;
  at: number;
  outcome: ScheduledRunOutcome;
  reason?: string;
};

/**
 * A routine's most recent runs, newest first, keyed by its stable id ({@link routineOf}) in the conversation that owns
 * it: each run is written in the commit that starts it and in the one that ends it, so the history needs no scan of
 * the task records, and a cancel retires it with the routine.
 */
export const RoutineRuns = defineDocFamily<{ runs: StoredRun[] }, null>({
  kind: "app.routine-runs",
  family: true,
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork does not inherit the routines, so it starts with none of their history.
  fork: "initial",
  initial: () => ({ runs: [] }),
  checkpointWhen: () => false,
});

/**
 * Notes one run of a recurring instruction in its routine's history: a run that starts once, a run that ended over its
 * running entry. A one-off is no routine a person can look back at, so it keeps none.
 */
async function recordRun(
  tx: Tx,
  instruction: ScheduledInstruction,
  run: StoredRun,
  updateOnly = false,
): Promise<void> {
  if (instruction.recurrence === undefined && !instruction.trial) return;
  if (
    instruction.trial &&
    run.outcome !== "running" &&
    !(await trialSource(tx, routineOf(instruction)))
  )
    return;
  const history = await tx.doc(
    RoutineRuns,
    instruction.conversationId,
    routineOf(instruction),
    null,
  );
  const index = history.runs.findIndex(({ id }) => id === run.id);
  if (index === -1) {
    if (updateOnly) return;
    history.runs.unshift(run);
  } else if (run.outcome !== "running" && history.runs[index]?.outcome === "running") {
    history.runs[index] = run;
  }
  if (history.runs.length > MAX_SCHEDULED_RUNS) history.runs.splice(MAX_SCHEDULED_RUNS);
}

/** Drops a routine's run history, as a cancel ends the routine. */
const forgetRoutine = (tx: Tx, instruction: ScheduledInstruction): Promise<void> =>
  tx.retireDoc(RoutineRuns, instruction.conversationId, routineOf(instruction));

const recurrenceId = (previous: TaskId): string => `${HOST_REQUEST_PREFIX.schedule}${previous}`;

/** Recover the occurrence that armed this one from the task number built into its ID. */
async function recurrenceParent(
  tx: Tx,
  child: ScheduledInstruction,
  expectedId: string,
): Promise<ScheduledInstruction | undefined> {
  const value = Number(child.id.slice(HOST_REQUEST_PREFIX.schedule.length));
  if (!Number.isSafeInteger(value) || value < 1) return;
  const taskId = value as TaskId;
  if (recurrenceId(taskId) !== child.id) return;
  const record = await tx.task(taskId);
  if (record?.kind !== deliveryKind()) return;
  const parent = record.input as ScheduledInstruction;
  if (parent.id === expectedId && parent.conversationId === child.conversationId) return parent;
}

export const DeliverScheduledInstruction = defineTask<
  ScheduledInstruction,
  DeliveryState,
  null,
  ScheduledDeliveryHooks
>({
  name: TASK_KIND.scheduledDelivery,
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    // A durable sleep: the task holds no invocation until runAt, and `onWake` moves the alarm.
    wait: (task, runtime, context) =>
      runtime.sleepUntil(task.input.runAt, { phase: "mark" }, context),
    mark: async (task, runtime, context) => {
      // The session may not spend: the due occurrence waits here, before it starts and before it arms its successor,
      // and asks again when the gate says. So the run happens once when the pause lifts, and the successor is armed
      // then, from that moment, rather than one run for each occurrence the pause passed over.
      const until = await workGate(runtime.hooks);
      if (until !== undefined) return runtime.sleepUntil(until, { phase: "mark" }, context);
      await runtime.commit(async (tx) => {
        if ((await tx.doc(ScheduleCancellation, task.id)).requested) {
          return {
            status: "terminal",
            outcome: { status: "aborted", reason: "The routine is gone" },
          };
        }
        if (task.input.trial && !(await trialSource(tx, routineOf(task.input)))) {
          return {
            status: "terminal",
            outcome: { status: "aborted", reason: "The routine is gone" },
          };
        }
        // Paused: this delivery does not run and arms no successor; resuming starts the instruction again.
        if ((await tx.doc(PausedSchedules)).paused.some(({ id }) => id === task.input.id)) {
          return { status: "terminal", outcome: { status: "aborted", reason: PAUSED_REASON } };
        }
        const deliveries = await tx.doc(ScheduleDeliveries);
        if (!deliveries.active.some(({ scheduleId }) => scheduleId === task.input.id)) {
          deliveries.active.push({
            scheduleId: task.input.id,
            conversationId: task.input.conversationId,
            instruction: task.input.instruction,
            runAt: task.input.runAt,
            ...(task.input.recurrence === undefined ? {} : { recurrence: task.input.recurrence }),
            ...(task.input.followUpDepth === undefined
              ? {}
              : { followUpDepth: task.input.followUpDepth }),
            ...(task.input.routine === undefined ? {} : { routine: task.input.routine }),
            ...(task.input.workflow === undefined ? {} : { workflow: task.input.workflow }),
          });
          // The run starts: its routine's history shows it running until it ends.
          await recordRun(tx, task.input, {
            id: task.input.id,
            at: runtime.now(),
            outcome: "running",
          });
        }
        // Read back from the document: the entry it was pushed as is a copy, so the next occurrence is set on the
        // document's own entry and stored with it.
        const delivery = deliveries.active.find(({ scheduleId }) => scheduleId === task.input.id)!;
        // A recurring instruction arms its next occurrence here, in code, and not by a model turn remembering to:
        // the successor is stored beside the delivery and created in the same commit, so a replay of this phase arms
        // it once and a chain cannot break because a run forgot to hand over.
        if (delivery.recurrence !== undefined && delivery.successor === undefined) {
          const successor: ScheduledInstruction = {
            id: recurrenceId(task.id),
            conversationId: delivery.conversationId,
            instruction: delivery.instruction,
            runAt: nextRecurrenceRunAt(delivery.runAt, delivery.recurrence, runtime.now()),
            recurrence: delivery.recurrence,
            from: delivery.scheduleId,
            routine: delivery.routine ?? delivery.scheduleId,
            ...(delivery.workflow === undefined ? {} : { workflow: delivery.workflow }),
          };
          delivery.successor = successor;
          await tx.createTask(DeliverScheduledInstruction, successor, {
            ownership: { kind: "conversation" },
            conversationId: delivery.conversationId,
            background: true,
          });
        }
        return { status: "running", checkpoint: { phase: "deliver" } };
      }, context);
    },
    deliver: async (task, runtime, context) => {
      // Waiting for the answer leaves the delivery recorded; it ends once the instruction is answered or fails.
      let waiting = false;
      let ended: Omit<StoredRun, "id" | "at"> | undefined;
      try {
        const conversation = await runtime.conversation(task.input.conversationId, context);
        // A routine that names a workflow runs it first, with no model turn: it says what the input is, or that there
        // is none, and a rerun of this phase reads the same run's outcome again.
        const ran =
          conversation === undefined || task.input.workflow === undefined
            ? undefined
            : await runWorkflow(
                runtime,
                {
                  source: task.input.id,
                  skill: task.input.workflow,
                  input: workflowInput(task.input, runtime.now()),
                  resume: task.state.checkpoint,
                },
                context,
              );
        // Another of the bot's workflows is running: the delivery waits for it, still recorded, and runs this phase
        // again.
        if (ran === "waiting") {
          waiting = true;
          return;
        }
        if (ran?.kind === "silent") {
          ended = { outcome: "succeeded" };
        } else if (conversation !== undefined) {
          const submission = await conversation.submit(
            {
              type: "input",
              content: formatScheduledInstruction(task.input) + workflowNote(task.input, ran),
              requestId: task.input.id,
              whenBusy: "followUp",
            },
            context,
          );
          const settled = await waitForSubmissionCheckpoint(
            runtime,
            submission.id,
            task.state.checkpoint,
            context,
          );
          waiting = settled === undefined;
          if (settled === undefined) return;
          // An answered instruction succeeded; one left unanswered failed, and its run says why.
          ended =
            ran?.kind === "failed"
              ? { outcome: "failed", reason: shorten(`its workflow failed: ${ran.reason}`) }
              : settled.status === "unanswered"
                ? { outcome: "failed", reason: failureReason(settled) }
                : { outcome: "succeeded" };
        } else {
          const missing = `Scheduled instruction ${task.input.id} conversation ${task.input.conversationId} is missing`;
          runtime.report(new Error(missing));
          ended = { outcome: "failed", reason: "its conversation is gone" };
        }
      } catch (error) {
        ended = {
          outcome: "failed",
          reason: shorten(error instanceof Error ? error.message : String(error)),
        };
        throw error;
      } finally {
        if (!waiting) {
          await runtime.commit(async (tx) => {
            const deliveries = await tx.doc(ScheduleDeliveries);
            const active = deliveries.active.some(({ scheduleId }) => scheduleId === task.input.id);
            removeDelivery(deliveries, task.input.id);
            // A stopped run can finish a retained history row. A cancellation that retired it clears this permission.
            if (
              ended !== undefined &&
              (active || (await tx.doc(ScheduleCancellation, task.id)).finishHistory)
            ) {
              await recordRun(
                tx,
                task.input,
                { id: task.input.id, at: runtime.now(), ...ended },
                !active,
              );
            }
            return { status: "running", checkpoint: { phase: "deliver" } };
          }, context);
        }
      }

      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (task, runtime, context) => {
    await runtime.commit(async (tx) => {
      removeDelivery(await tx.doc(ScheduleDeliveries), task.input.id);
      return { status: "terminal", outcome: { status: "aborted" } };
    }, context);
  },
});

/** What a routine's workflow gets as `input`: the routine and this run of it. */
const workflowInput = (scheduled: ScheduledInstruction, now: number) => ({
  routine: { id: routineOf(scheduled), instruction: scheduled.instruction },
  run: {
    id: scheduled.id,
    runAt: scheduled.runAt,
    now,
    ...(scheduled.from === undefined ? {} : { from: scheduled.from }),
    ...(scheduled.followUpDepth === undefined ? {} : { followUpDepth: scheduled.followUpDepth }),
    ...(scheduled.trial ? { trial: true } : {}),
  },
});

/** What the input says of a routine's workflow: what it returned, or why it failed; nothing without one. */
function workflowNote(scheduled: ScheduledInstruction, ran: WorkflowOutcome | undefined): string {
  if (ran === undefined || ran.kind === "silent") return "";
  return ran.kind === "said"
    ? `\n\nIts workflow, the skill ${scheduled.workflow}'s, already ran and returned:\n${ran.text}`
    : `\n\nIts workflow, the skill ${scheduled.workflow}'s, failed: ${ran.reason}. Tell the person, so they can fix it.`;
}

const removeDelivery = (
  deliveries: { active: Array<{ scheduleId: string }> },
  scheduleId: string,
): void => {
  const index = deliveries.active.findIndex((delivery) => delivery.scheduleId === scheduleId);
  if (index !== -1) deliveries.active.splice(index, 1);
};

const SCHEDULED_TITLE_CHARS = 120;

/** The summary of an instruction waiting for its time: `undefined` for any other task, or one already delivering. */
export const scheduledSummary = (task: {
  readonly kind: string;
  readonly input: unknown;
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
}): ScheduledSummary | undefined => {
  if (task.kind !== DeliverScheduledInstruction.definition.name) return undefined;
  const { status, checkpoint } = task.state;
  const phase = (checkpoint as DeliveryState | undefined)?.phase;
  // It waits while pending or sleeping (a sleeping delivery has `mark` as its next phase) and while the `wait` phase
  // runs to start the sleep; from `mark` running on, or in `deliver`, it is delivering.
  const waiting =
    ((status === "pending" || status === "sleeping") && phase !== "deliver") ||
    (status === "running" && phase === "wait");
  if (!waiting) return undefined;
  return summaryOf(task.input as ScheduledInstruction);
};

/** The instruction's first line, shortened to a title. */
const titleOf = (instruction: ScheduledInstruction): string => {
  const line = instruction.instruction.trim().split("\n", 1)[0] ?? "";
  return line.length > SCHEDULED_TITLE_CHARS
    ? `${line.slice(0, SCHEDULED_TITLE_CHARS - 1)}…`
    : line;
};

/** The summary a person's list shows for one instruction. */
const summaryOf = (input: ScheduledInstruction, paused = false): ScheduledSummary => {
  const { cadence, days, timezone } = input.recurrence ?? {};
  const at = days === undefined ? undefined : localDateTime(input.runAt, timezone!);
  return {
    id: input.id,
    title: titleOf(input),
    conversationId: input.conversationId,
    instruction: input.instruction,
    nextAt: input.runAt,
    ...(cadence === undefined
      ? {}
      : { every: cadence.interval === 1 ? cadence.unit : `${cadence.interval} ${cadence.unit}s` }),
    // A routine on chosen days: the days and its local time, and `every` in words a client without them still reads.
    ...(days === undefined || at === undefined
      ? {}
      : {
          every: daysEvery(days),
          days: [...days],
          time: input.recurrence!.time ?? wallTimeOf(at),
          timezone: timezone!,
        }),
    ...(paused ? { paused: true as const } : {}),
    routine: routineOf(input),
  };
};

/** The statuses of a delivery task that has not ended: it waits for its time, or it is delivering. */
const LIVE_DELIVERY_STATUSES = ["pending", "running", "sleeping", "waiting", "completing"] as const;
const DELIVERY_SCAN_PAGE = 100;

/** One delivery as a person's list, a cancellation and a change read it from its task. */
export type LiveDelivery = {
  readonly taskId: TaskId;
  /** What it will carry out, and the id a person sees. */
  readonly instruction: ScheduledInstruction;
  /** Its deadline is being handled, so it is no longer a waiting row. */
  readonly delivering: boolean;
  /** Its start was committed, even if cancellation has since detached its active delivery. */
  readonly started: boolean;
  /** It is in the active deliveries, so a recurring successor may still be derived from it. */
  readonly active: boolean;
  /** It is already abort-marked and on its way out: it never runs again. */
  readonly cancelled: boolean;
};

type DeliveryTaskRecord = {
  readonly id: TaskId;
  readonly kind: string;
  readonly input: unknown;
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
};

const deliveryKind = (): string => DeliverScheduledInstruction.definition.name;

/** Scan the durable record of each delivery that has not ended. */
async function* liveDeliveryRecords(tx: Tx, conversationId?: ConversationId) {
  const kind = deliveryKind();
  for (const status of LIVE_DELIVERY_STATUSES) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks(
        {
          kind,
          status,
          ...(conversationId === undefined ? {} : { conversationId }),
        },
        DELIVERY_SCAN_PAGE,
        cursor,
      );
      for (const record of page.items) if (record.kind === kind) yield record;
      cursor = page.next;
    } while (cursor !== undefined);
  }
}

/**
 * The deliveries that have not ended, from the task records the session keeps: with `conversationId` only that
 * conversation's. A task is read the way the list reads it, so this costs no store of its own.
 */
export async function liveDeliveries(
  tx: Tx,
  conversationId?: ConversationId,
  includeTrials = false,
): Promise<LiveDelivery[]> {
  const active = new Set(
    (await tx.doc(ScheduleDeliveries)).active.map(({ scheduleId }) => scheduleId),
  );
  const found: LiveDelivery[] = [];
  for await (const record of liveDeliveryRecords(tx, conversationId)) {
    const instruction = record.input as ScheduledInstruction;
    if (instruction.trial && !includeTrials) continue;
    found.push({
      taskId: record.id,
      instruction,
      delivering: scheduledSummary(record) === undefined,
      started:
        record.state.status === "completing" ||
        (record.state.checkpoint as DeliveryState | undefined)?.phase === "deliver",
      active: active.has(instruction.id),
      cancelled:
        record.abortRequested === true || (await tx.doc(ScheduleCancellation, record.id)).requested,
    });
  }
  return found;
}

/** Find the routine by its stable ID, including a paused routine whose delivery has already stopped. */
async function trialSource(
  tx: Tx,
  routine: string,
  deliveries?: LiveDelivery[],
): Promise<ScheduledInstruction | undefined> {
  const paused = (await tx.doc(PausedSchedules)).paused.find((each) => routineOf(each) === routine);
  if (paused !== undefined) return paused;
  return (deliveries ?? (await liveDeliveries(tx))).find(
    ({ instruction, cancelled, started, active }) =>
      !cancelled &&
      (!started || active) &&
      !instruction.trial &&
      routineOf(instruction) === routine,
  )?.instruction;
}

/** Queue one test through the regular scheduler, with nothing to change or reschedule. */
export async function testInstruction(
  tx: Tx,
  routine: string,
  now: number,
): Promise<"started" | "already" | "missing"> {
  const deliveries = await liveDeliveries(tx, undefined, true);
  const source = await trialSource(tx, routine, deliveries);
  if (source === undefined) return "missing";
  if (
    deliveries.some(
      ({ instruction, cancelled }) =>
        !cancelled && instruction.trial && routineOf(instruction) === routine,
    )
  )
    return "already";
  await tx.createTask(
    DeliverScheduledInstruction,
    {
      id: `${HOST_REQUEST_PREFIX.schedule}test:${crypto.randomUUID()}`,
      conversationId: source.conversationId,
      instruction: source.instruction,
      runAt: now,
      routine,
      trial: true,
      ...(source.workflow === undefined ? {} : { workflow: source.workflow }),
    },
    {
      ownership: { kind: "conversation" },
      conversationId: source.conversationId,
      background: true,
    },
  );
  return "started";
}

/** How a delivery that has ended did so: `undefined` while none with that id has. */
export async function endedDelivery(
  tx: Tx,
  conversationId: ConversationId,
  scheduleId: string,
): Promise<"aborted" | "completed" | "failed" | undefined> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanTasks(
      { kind: deliveryKind(), status: "terminal", conversationId },
      DELIVERY_SCAN_PAGE,
      cursor,
    );
    const ended = page.items.find(
      (record) => (record.input as ScheduledInstruction).id === scheduleId,
    );
    if (ended !== undefined) {
      const outcome = (ended.state as { outcome?: { status?: string } }).outcome?.status;
      return outcome === "aborted" || outcome === "completed" ? outcome : "failed";
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

/** A delivery that ended: what it was, how it ended, and why its own outcome says so. */
export type EndedDelivery = {
  readonly instruction: ScheduledInstruction;
  readonly outcome: "aborted" | "completed" | "failed" | "orphaned";
  /** What the task's outcome recorded as the reason, when it recorded one. */
  readonly reason?: string;
};

/**
 * The deliveries that ended, newest first, as the supervisor reads them to notice a chain that stopped without
 * handing over. Newest first with a page limit, so a session that has run for months costs one short read per look.
 */
export async function endedDeliveries(tx: Tx, limit: number): Promise<EndedDelivery[]> {
  const page = await tx.scanTasks(
    { kind: deliveryKind(), status: "terminal", order: "descending" },
    limit,
    undefined,
  );
  return page.items.flatMap((record) => {
    if (record.kind !== deliveryKind()) return [];
    const outcome = (
      record.state as {
        outcome?: { status?: string; error?: { message?: string }; reason?: string };
      }
    ).outcome;
    const status = outcome?.status;
    return [
      {
        instruction: record.input as ScheduledInstruction,
        outcome:
          status === "completed" || status === "aborted" || status === "orphaned"
            ? status
            : "failed",
        ...(outcome?.error?.message === undefined && outcome?.reason === undefined
          ? {}
          : { reason: outcome.error?.message ?? outcome.reason }),
      },
    ];
  });
}

/** Stops a duplicate occurrence and any recurrence it already handed off. Its existing history stays. */
export async function stopDuplicateDelivery(
  harness: Harness,
  instruction: ScheduledInstruction,
  context: Context,
): Promise<void> {
  const waiting = await harness.commit(
    async (tx) =>
      requestDeliveryBranchStop(
        tx,
        instruction,
        await liveDeliveries(tx, instruction.conversationId),
      ),
    context,
  );
  for (const id of waiting) await harness.abortTask(id, context);
}

/** Stop the chosen occurrence and only its successors, preserving another branch of the same routine. */
export async function requestDeliveryBranchStop(
  tx: Tx,
  instruction: Pick<ScheduledInstruction, "id" | "routine" | "conversationId">,
  live: readonly LiveDelivery[],
): Promise<TaskId[]> {
  const routine = routineOf(instruction);
  const known = new Map(live.map(({ instruction: each }) => [each.id, each]));
  const legacyParents = new Map<string, string>();
  // A successor created by the older sourceScheduleId protocol can lack its parent in the task input.
  for (const active of (await tx.doc(ScheduleDeliveries)).active) {
    if (active.conversationId === instruction.conversationId && active.successor !== undefined)
      legacyParents.set(active.successor.id, active.scheduleId);
  }

  const selected: LiveDelivery[] = [];
  for (const delivery of live) {
    const seen = new Set<string>();
    let each: ScheduledInstruction | undefined = delivery.instruction;
    while (each !== undefined && !seen.has(each.id)) {
      if (each.conversationId !== instruction.conversationId || routineOf(each) !== routine) break;
      if (each.id === instruction.id) {
        selected.push(delivery);
        break;
      }
      if (each.recurrence === undefined) break;
      const parentId: string | undefined = each.from ?? legacyParents.get(each.id);
      if (parentId === undefined) break;
      if (parentId === instruction.id) {
        selected.push(delivery);
        break;
      }
      seen.add(each.id);
      each = known.get(parentId) ?? (await recurrenceParent(tx, each, parentId));
      if (each !== undefined) known.set(each.id, each);
    }
  }
  return requestDeliveryStop(tx, selected);
}

/** Stops all scheduled work of a deleted bot and removes paused instructions that would otherwise outlive it. */
export async function stopConversationSchedules(
  harness: Harness,
  conversationId: ConversationId,
  context: Context,
): Promise<void> {
  const waiting = await harness.commit(async (tx) => {
    const paused = await tx.doc(PausedSchedules);
    paused.paused = paused.paused.filter((each) => each.conversationId !== conversationId);
    return requestDeliveryStop(tx, await liveDeliveries(tx, conversationId, true));
  }, context);
  for (const id of waiting) await harness.abortTask(id, context);
}

/** Detach started runs and record the stop before a due task can race Harness.abortTask to the Session line. */
async function requestDeliveryStop(
  tx: Tx,
  selected: readonly LiveDelivery[],
  history: "retain" | "retire" = "retain",
): Promise<TaskId[]> {
  const deliveries = await tx.doc(ScheduleDeliveries);
  const waiting: TaskId[] = [];
  for (const { instruction, active, started, cancelled, taskId } of selected) {
    if (active) removeDelivery(deliveries, instruction.id);
    if (cancelled && history === "retain") continue;
    const stop = await tx.doc(ScheduleCancellation, taskId);
    if (history === "retire") delete stop.finishHistory;
    else if (active && started) stop.finishHistory = true;
    if (cancelled) continue;
    stop.requested = true;
    if (!started) waiting.push(taskId);
  }
  return waiting;
}

/** Replace a waiting delivery and stop its old deadline in the same commit. */
export async function replaceWaitingDelivery(
  tx: Tx,
  previous: LiveDelivery,
  replacement: ScheduledInstruction,
): Promise<TaskId[]> {
  await tx.createTask(DeliverScheduledInstruction, replacement, {
    ownership: { kind: "conversation" },
    conversationId: replacement.conversationId,
    background: true,
  });
  return requestDeliveryStop(tx, [previous]);
}

type InstructionTarget = string | { readonly routineId: string };

const matchesInstruction = (
  instruction: ScheduledInstruction,
  target: InstructionTarget,
): boolean =>
  typeof target === "string"
    ? instruction.id === target
    : routineOf(instruction) === target.routineId;

function findDelivery(
  deliveries: readonly LiveDelivery[],
  target: InstructionTarget,
): LiveDelivery | undefined {
  if (typeof target === "string")
    return deliveries.find(({ instruction }) => matchesInstruction(instruction, target));
  // The next occurrence can wait while this one runs. A routine control applies to the waiting one first.
  const matches = deliveries.filter(
    ({ instruction, cancelled }) => !cancelled && matchesInstruction(instruction, target),
  );
  return matches.find(({ started }) => !started) ?? matches[0];
}

type CancellationOutcome =
  | { readonly kind: "cancelled" | "already-cancelled"; readonly delivering: boolean }
  | { readonly kind: "missing" };

/**
 * Ends a routine and retires its history. Runs that started may finish. With `conversationId`, only that
 * conversation's routine is eligible, as when the agent cancels one of its own instructions.
 */
export async function cancelInstruction(
  harness: Harness,
  target: InstructionTarget,
  context: Context,
  conversationId?: ConversationId,
): Promise<CancellationOutcome> {
  const result = await harness.commit(async (tx) => {
    const paused = removePaused(await tx.doc(PausedSchedules), target, conversationId);
    const live = await liveDeliveries(tx, conversationId, true);
    const selected = findDelivery(
      live.filter(({ instruction }) => !instruction.trial),
      paused?.id ?? target,
    );
    const instruction = selected?.instruction ?? paused;
    if (instruction === undefined) return { kind: "missing" } as const;
    if (
      paused === undefined &&
      selected !== undefined &&
      (selected.cancelled || (selected.started && !selected.active))
    )
      return { kind: "already-cancelled", delivering: selected.started } as const;

    const routine = routineOf(instruction);
    const chain = live.filter(
      ({ instruction: each }) =>
        each.conversationId === instruction.conversationId && routineOf(each) === routine,
    );
    // Detach runs in the same commit that retires their history, so a completion cannot write it back.
    const beforeStart = await requestDeliveryStop(tx, chain, "retire");
    await forgetRoutine(tx, instruction);
    return { kind: "cancelled", delivering: selected?.started ?? false, beforeStart } as const;
  }, context);

  if (result.kind !== "cancelled") return result;
  for (const id of result.beforeStart) await harness.abortTask(id, context);
  return { kind: "cancelled", delivering: result.delivering };
}

/** Drops one paused instruction from the document; the instruction as it was paused, or `undefined`. */
const removePaused = (
  paused: { paused: ScheduledInstruction[] },
  target: InstructionTarget,
  conversationId?: ConversationId,
): ScheduledInstruction | undefined => {
  const index = paused.paused.findIndex(
    (each) =>
      matchesInstruction(each, target) &&
      (conversationId === undefined || each.conversationId === conversationId),
  );
  if (index === -1) return undefined;
  const [removed] = paused.paused.splice(index, 1);
  return removed === undefined ? undefined : copyInstruction(removed);
};

/** A plain copy of an instruction read from a draft, which is settled when its commit returns. */
const copyInstruction = (instruction: ScheduledInstruction): ScheduledInstruction =>
  JSON.parse(JSON.stringify(instruction)) as ScheduledInstruction;

/** What a pause found: the instruction it paused, one already paused, one running now with nothing after it, or none. */
export type PauseOutcome =
  | { readonly kind: "paused"; readonly instruction: ScheduledInstruction }
  | { readonly kind: "already"; readonly instruction: ScheduledInstruction }
  | { readonly kind: "running-once" }
  | { readonly kind: "missing" };

/**
 * Pauses one instruction, in one commit. A recurring instruction being delivered right now pauses at its next
 * occurrence, which its run armed when it started; the run going on may finish. With `conversationId` only that
 * conversation's instruction is found, as the agent's tool finds its own.
 */
export async function pauseInstruction(
  tx: Tx,
  requested: InstructionTarget,
  conversationId?: ConversationId,
): Promise<PauseOutcome> {
  const paused = await tx.doc(PausedSchedules);
  const mine = (target: InstructionTarget) =>
    paused.paused.find(
      (each) =>
        matchesInstruction(each, target) &&
        (conversationId === undefined || each.conversationId === conversationId),
    );
  const already = mine(requested);
  if (already !== undefined) return { kind: "already", instruction: copyInstruction(already) };
  const live = (await liveDeliveries(tx, conversationId)).filter(({ cancelled }) => !cancelled);
  const found = findDelivery(live, requested);
  if (found === undefined) return { kind: "missing" };
  let target = found;
  if (found.started) {
    const successorId = (await tx.doc(ScheduleDeliveries)).active.find(
      (entry) => entry.scheduleId === found.instruction.id,
    )?.successor?.id;
    const successor = live.find(({ instruction }) => instruction.id === successorId);
    if (successor === undefined || successor.started) return { kind: "running-once" };
    const successorPaused = mine(successor.instruction.id);
    if (successorPaused !== undefined) {
      return { kind: "already", instruction: copyInstruction(successorPaused) };
    }
    target = successor;
  }
  const instruction = copyInstruction(target.instruction);
  paused.paused.push(instruction);
  return { kind: "paused", instruction };
}

/**
 * When a resumed instruction runs: at its own deadline while that is still ahead, else a recurring one at its next
 * occurrence after now (missed ones are skipped, as a new routine waits for its next time) and a one-off at once.
 */
export function resumedRunAt(instruction: ScheduledInstruction, now: number): number {
  if (instruction.runAt > now) return instruction.runAt;
  if (instruction.recurrence === undefined) return now;
  return nextRecurrenceRunAt(instruction.runAt, instruction.recurrence, now);
}

/** What a resume found: the instruction as it runs from now on, one that was not paused, or none. */
export type ResumeOutcome =
  | { readonly kind: "resumed"; readonly instruction: ScheduledInstruction }
  | { readonly kind: "not-paused"; readonly instruction: ScheduledInstruction }
  | { readonly kind: "missing" };

/**
 * Resumes one paused instruction, in one commit: its delivery, if it still waits, keeps its time; one that woke while
 * paused ended without running, so a new delivery starts under the same id at {@link resumedRunAt}.
 */
export async function resumeInstruction(
  tx: Tx,
  target: InstructionTarget,
  now: number,
  conversationId?: ConversationId,
): Promise<ResumeOutcome> {
  const resumed = removePaused(await tx.doc(PausedSchedules), target, conversationId);
  const deliveries = (await liveDeliveries(tx, conversationId)).filter(
    ({ cancelled }) => !cancelled,
  );
  const live = findDelivery(deliveries, resumed?.id ?? target);
  if (resumed === undefined) {
    return live === undefined
      ? { kind: "missing" }
      : { kind: "not-paused", instruction: live.instruction };
  }
  if (live !== undefined) return { kind: "resumed", instruction: live.instruction };
  const instruction: ScheduledInstruction = { ...resumed, runAt: resumedRunAt(resumed, now) };
  await tx.createTask(DeliverScheduledInstruction, instruction, {
    ownership: { kind: "conversation" },
    conversationId: instruction.conversationId,
    background: true,
  });
  return { kind: "resumed", instruction };
}

/**
 * How many instructions a conversation holds: the ones waiting for their time and the paused ones, each once. A
 * delivery running now is not counted; the next occurrence a recurring one armed is.
 */
export async function scheduledCount(tx: Tx, conversationId: ConversationId): Promise<number> {
  const paused = (await tx.doc(PausedSchedules)).paused.filter(
    (each) => each.conversationId === conversationId,
  );
  const pausedIds = new Set(paused.map(({ id }) => id));
  const waiting = (await liveDeliveries(tx, conversationId)).filter(
    ({ instruction, delivering, cancelled }) =>
      !delivering && !cancelled && !pausedIds.has(instruction.id),
  );
  return waiting.length + paused.length;
}

/** The paused instructions, with those of a conversation that is gone dropped, as the session reads them on open. */
async function pausedInstructions(tx: Tx): Promise<ScheduledInstruction[]> {
  const paused = await tx.doc(PausedSchedules);
  for (const each of [...paused.paused]) {
    if ((await tx.conversation(each.conversationId)) === undefined) removePaused(paused, each.id);
  }
  return paused.paused.map(copyInstruction);
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** How long until `runAt`, in the words a person reads. */
function untilWords(runAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((runAt - now) / 1000));
  if (seconds < 60) return seconds <= 1 ? "now" : `in ${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours} ${hours === 1 ? "hour" : "hours"}`;
  const days = Math.floor(hours / 24);
  return `in ${days} ${days === 1 ? "day" : "days"}`;
}

/** The deadline as a wall clock: a recurring instruction's own timezone, else UTC. */
function deadlineWords(runAt: number, timezone: string): string {
  const at = localDateTime(runAt, timezone);
  return `${at.year}-${pad(at.month)}-${pad(at.day)} at ${pad(at.hour)}:${pad(at.minute)} ${timezone}`;
}

/** The cadence of one instruction, in words: `once`, `every day`, `every 2 weeks`, `on weekdays`, `on Mon, Fri`. */
export function cadenceWords(recurrence: ScheduleRecurrence | undefined): string {
  if (recurrence === undefined) return "once";
  if (recurrence.days !== undefined) return daysPhrase(recurrence.days);
  const { interval, unit } = recurrence.cadence;
  return interval === 1 ? `every ${unit}` : `every ${interval} ${unit}s`;
}

/** One line a person reads: what it will do, when it is next due, and its cadence. */
export function describeScheduled(instruction: ScheduledInstruction, now: number): string {
  const timezone = instruction.recurrence?.timezone ?? "UTC";
  const when = `${untilWords(instruction.runAt, now)}, on ${deadlineWords(instruction.runAt, timezone)}`;
  const workflow =
    instruction.workflow === undefined
      ? ""
      : `, runs the skill ${instruction.workflow}'s workflow first`;
  return `${instruction.id}: ${JSON.stringify(instruction.instruction)} — ${cadenceWords(instruction.recurrence)}, ${when}${workflow}`;
}

/**
 * The instructions waiting for their time, the paused ones, and each routine's recent runs, kept current from the task
 * records, the paused document and the run histories as they are committed.
 */
export class ScheduledList {
  readonly #byId = new Map<string, ScheduledSummary>();
  #paused = new Map<string, ScheduledSummary>();
  /** Each routine's runs, newest first, by its stable id. */
  readonly #runs = new Map<string, readonly ScheduledRun[]>();

  /** Load the visible routines and their histories from durable state when the Session opens. */
  async restore(harness: Harness, context: Context): Promise<void> {
    const routines = new Map<string, ConversationId>();
    const note = (instruction: ScheduledInstruction): void => {
      routines.set(routineOf(instruction), instruction.conversationId);
    };
    await harness.commit(async (tx) => {
      const paused = await pausedInstructions(tx);
      this.pause(paused);
      paused.forEach(note);
      for await (const task of liveDeliveryRecords(tx)) {
        this.track(task);
        note(task.input as ScheduledInstruction);
      }
    }, context);
    for (const [routine, conversation] of routines) {
      const history = await harness.snapshot(RoutineRuns, conversation, routine, context);
      if (history !== undefined) this.runs(routine, history.runs);
    }
  }

  /** Apply a committed change to the list, returning whether its projection changed. */
  observe(change: CommitChange): boolean {
    if (change.type === "task" && change.value.kind === deliveryKind())
      return this.track(change.value);
    if (change.type !== "document") return false;
    if (change.record.kind === RoutineRuns.definition.kind && change.record.key !== undefined) {
      const runs =
        change.kind === "change" ? (change.value as unknown as { runs: ScheduledRun[] }).runs : [];
      return this.runs(change.record.key, runs);
    }
    if (change.kind === "change" && change.record.kind === PausedSchedules.definition.kind)
      return this.pause((change.value as unknown as { paused: ScheduledInstruction[] }).paused);
    return false;
  }

  /** Notes a delivery task's new state; true when the list a person sees changed. */
  track(task: Parameters<typeof scheduledSummary>[0]): boolean {
    const id = (task.input as ScheduledInstruction).id;
    const summary = (task.input as ScheduledInstruction).trial ? undefined : scheduledSummary(task);
    if (summary === undefined) return this.#byId.delete(id);
    const before = this.#byId.get(id);
    this.#byId.set(id, summary);
    return before === undefined || JSON.stringify(before) !== JSON.stringify(summary);
  }

  /** Takes the paused instructions as the document holds them now; true when the list changed. */
  pause(paused: readonly ScheduledInstruction[]): boolean {
    const next = new Map(paused.map((each) => [each.id, summaryOf(each, true)] as const));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...this.#paused]);
    this.#paused = next;
    return changed;
  }

  /** Takes one routine's run history as its document holds it now (none once retired); true when it changed. */
  runs(routine: string, runs: readonly ScheduledRun[]): boolean {
    const before = this.#runs.get(routine) ?? [];
    if (runs.length === 0) this.#runs.delete(routine);
    else
      this.#runs.set(
        routine,
        runs.map((run) => ({ ...run })),
      );
    return JSON.stringify(before) !== JSON.stringify(runs);
  }

  /**
   * Next to run first; a paused instruction is listed once, as paused, with the deadline it had. Each carries its
   * routine's recent runs.
   */
  list(): ScheduledSummary[] {
    const all = new Map(this.#byId);
    for (const [id, summary] of this.#paused) all.set(id, summary);
    return [...all.values()]
      .map((summary) => {
        const runs = this.#runs.get(summary.routine);
        return runs === undefined ? summary : { ...summary, runs };
      })
      .sort((left, right) => left.nextAt - right.nextAt || left.id.localeCompare(right.id));
  }
}
