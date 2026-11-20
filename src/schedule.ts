import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  defineTask,
  type Harness,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { formatScheduledInstruction, type ScheduledSummary, TASK_KIND } from "./protocol.ts";
import { HOST_REQUEST_PREFIX } from "./request-ids.ts";
import { waitForSubmissionCheckpoint } from "@earendil-works/pi-durable";

export type ScheduleCadence = {
  readonly unit: "minute" | "hour" | "day" | "week" | "month";
  readonly interval: number;
};

export type ScheduleRecurrence = {
  readonly cadence: ScheduleCadence;
  /** IANA timezone used to interpret calendar recurrence, including daylight-saving transitions. */
  readonly timezone: string;
};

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
};

type DeliveryState = { phase: "wait" } | { phase: "mark" } | { phase: "deliver" };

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
    /** The next occurrence a recurring instruction armed when this one started, so a replay arms it once. */
    successor?: ScheduledInstruction;
    /** The follow-ups this delivery's run created, so a run cannot multiply its own work. */
    followUps?: ScheduledInstruction[];
    /** How many follow-ups deep this delivery's instruction is; absent at depth 0, the instruction a person scheduled. */
    followUpDepth?: number;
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

export const DeliverScheduledInstruction = defineTask<ScheduledInstruction, DeliveryState, null>({
  name: TASK_KIND.scheduledDelivery,
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    // A durable sleep: the task holds no invocation until runAt, and `onWake` moves the alarm.
    wait: (task, runtime, context) =>
      runtime.sleepUntil(task.input.runAt, { phase: "mark" }, context),
    mark: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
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
            id: `${HOST_REQUEST_PREFIX.schedule}${task.id}`,
            conversationId: delivery.conversationId,
            instruction: delivery.instruction,
            runAt: nextRecurrenceRunAt(delivery.runAt, delivery.recurrence, runtime.now()),
            recurrence: delivery.recurrence,
            from: delivery.scheduleId,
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
      try {
        const conversation = await runtime.conversation(task.input.conversationId, context);
        if (conversation !== undefined) {
          const submission = await conversation.submit(
            {
              type: "input",
              content: formatScheduledInstruction(task.input),
              requestId: task.input.id,
              whenBusy: "followUp",
            },
            context,
          );
          waiting =
            (await waitForSubmissionCheckpoint(
              runtime,
              submission.id,
              task.state.checkpoint,
              context,
            )) === undefined;
          if (waiting) return;
        } else {
          runtime.report(
            new Error(
              `Scheduled instruction ${task.input.id} conversation ${task.input.conversationId} is missing`,
            ),
          );
        }
      } finally {
        if (!waiting) {
          await runtime.commit(async (tx) => {
            removeDelivery(await tx.doc(ScheduleDeliveries), task.input.id);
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
  const input = task.input as ScheduledInstruction;
  const line = input.instruction.trim().split("\n", 1)[0] ?? "";
  const { cadence } = input.recurrence ?? {};
  return {
    id: input.id,
    title:
      line.length > SCHEDULED_TITLE_CHARS ? `${line.slice(0, SCHEDULED_TITLE_CHARS - 1)}…` : line,
    nextAt: input.runAt,
    ...(cadence === undefined
      ? {}
      : { every: cadence.interval === 1 ? cadence.unit : `${cadence.interval} ${cadence.unit}s` }),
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
  /** Its input is in the conversation now, so it is no longer waiting for its time. */
  readonly delivering: boolean;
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

/**
 * The deliveries that have not ended, from the task records the session keeps: with `conversationId` only that
 * conversation's. A task is read the way the list reads it, so this costs no store of its own.
 */
export async function liveDeliveries(
  tx: Tx,
  conversationId?: ConversationId,
): Promise<LiveDelivery[]> {
  const active = new Set((await tx.doc(ScheduleDeliveries)).active.map((each) => each.scheduleId));
  const found: LiveDelivery[] = [];
  for (const status of LIVE_DELIVERY_STATUSES) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks(
        {
          kind: deliveryKind(),
          status,
          ...(conversationId === undefined ? {} : { conversationId }),
        },
        DELIVERY_SCAN_PAGE,
        cursor,
      );
      for (const record of page.items) {
        if (record.kind !== deliveryKind()) continue;
        const instruction = record.input as ScheduledInstruction;
        found.push({
          taskId: record.id,
          instruction,
          delivering: scheduledSummary(record as DeliveryTaskRecord) === undefined,
          active: active.has(instruction.id),
          // Abort-marked: on its way out, so nothing cancels or changes it again.
          cancelled: record.abortRequested === true,
        });
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }
  return found;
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

/**
 * Stops one live delivery, so it never runs again and a recurring one has no successor: a waiting delivery's task ends
 * through its abort protocol, and a delivery already running loses its active entry and the next occurrence it armed
 * when it started — the run it started may finish.
 */
export async function stopDelivery(
  harness: Harness,
  delivery: LiveDelivery,
  context: Context,
): Promise<void> {
  if (delivery.delivering) {
    const successor = await harness.commit(async (tx) => {
      const deliveries = await tx.doc(ScheduleDeliveries);
      const found = deliveries.active.find((entry) => entry.scheduleId === delivery.instruction.id);
      removeDelivery(deliveries, delivery.instruction.id);
      // A plain copy: the draft is settled when the commit returns, so the next occurrence is read out here.
      return found?.successor === undefined ? undefined : { ...found.successor };
    }, context);
    // The next occurrence was armed when this one started, so a cancelled chain stops with its successor too.
    if (successor === undefined) return;
    const next = await harness.commit(
      async (tx) =>
        (await liveDeliveries(tx)).find(
          ({ instruction, cancelled }) => instruction.id === successor.id && !cancelled,
        ),
      context,
    );
    if (next !== undefined) await stopDelivery(harness, next, context);
    return;
  }
  await harness.abortTask(delivery.taskId, context);
}

/** A person's cancel, by instruction id, across the session: true when something was stopped. */
export async function cancelInstruction(
  harness: Harness,
  scheduleId: string,
  context: Context,
): Promise<boolean> {
  const found = await harness.commit(async (tx) => {
    const live = await liveDeliveries(tx);
    return live.find(({ instruction }) => instruction.id === scheduleId);
  }, context);
  if (found === undefined) return false;
  await stopDelivery(harness, found, context);
  return true;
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

/** The cadence of one instruction, in words: `once`, `every day`, `every 2 weeks`. */
export function cadenceWords(recurrence: ScheduleRecurrence | undefined): string {
  if (recurrence === undefined) return "once";
  const { interval, unit } = recurrence.cadence;
  return interval === 1 ? `every ${unit}` : `every ${interval} ${unit}s`;
}

/** One line a person reads: what it will do, when it is next due, and its cadence. */
export function describeScheduled(instruction: ScheduledInstruction, now: number): string {
  const timezone = instruction.recurrence?.timezone ?? "UTC";
  const when = `${untilWords(instruction.runAt, now)}, on ${deadlineWords(instruction.runAt, timezone)}`;
  return `${instruction.id}: ${JSON.stringify(instruction.instruction)} — ${cadenceWords(instruction.recurrence)}, ${when}`;
}

/** The instructions waiting for their time, kept current from the task records as they are committed. */
export class ScheduledList {
  readonly #byId = new Map<string, ScheduledSummary>();

  /** Notes a delivery task's new state; true when the list a person sees changed. */
  track(task: Parameters<typeof scheduledSummary>[0]): boolean {
    const id = (task.input as ScheduledInstruction).id;
    const summary = scheduledSummary(task);
    if (summary === undefined) return this.#byId.delete(id);
    const before = this.#byId.get(id);
    this.#byId.set(id, summary);
    return before === undefined || JSON.stringify(before) !== JSON.stringify(summary);
  }

  /** Next to run first. */
  list(): ScheduledSummary[] {
    return [...this.#byId.values()].sort(
      (left, right) => left.nextAt - right.nextAt || left.id.localeCompare(right.id),
    );
  }
}
