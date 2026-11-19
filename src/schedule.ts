import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  defineTask,
  type TaskId,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { formatScheduledInstruction, type ScheduledSummary, TASK_KIND } from "./protocol.ts";
import { settledOrWait } from "./settle.ts";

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

/** One instruction a delivery is carrying out, as the document records it while its run is live. */
export type ActiveDelivery = {
  scheduleId: string;
  conversationId: ConversationId;
  instruction: string;
  runAt: number;
  recurrence?: ScheduleRecurrence;
  /** The next occurrence this run created; a cancel takes it back with the chain. */
  successor?: ScheduledInstruction;
  /**
   * Set when a person cancelled the instruction while it was being carried out: its own run may finish, and its
   * successor is not created. The entry goes when the run ends, as any delivery's does.
   */
  cancelled?: boolean;
};

/** Deliveries currently running, so `schedule` can reject accidental recursion. */
export const ScheduleDeliveries = defineDoc<{
  active: ActiveDelivery[];
}>({
  kind: "app.schedule-deliveries",
  version: 1,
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
            (await settledOrWait(
              runtime,
              task.input.conversationId,
              submission,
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

/** One live delivery task of the session: the instruction it carries, and the record the engine keeps of it. */
export type LiveDelivery = {
  readonly id: TaskId;
  readonly input: ScheduledInstruction;
  readonly record: TaskRecord<JsonValue, JsonValue, JsonValue>;
};

const DELIVERY_KIND = DeliverScheduledInstruction.definition.name;
const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;
const SCAN_PAGE = 100;
/** Terminal records looked at when an id names nothing live: enough to say it ran or was cancelled. */
const RECENT_ENDED = 100;

/** The delivery tasks this session holds that have not ended, waiting for their time or being carried out. */
export async function liveDeliveries(tx: Tx): Promise<LiveDelivery[]> {
  const found: LiveDelivery[] = [];
  for (const status of LIVE_STATUSES) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ kind: DELIVERY_KIND, status }, SCAN_PAGE, cursor);
      for (const record of page.items) {
        found.push({ id: record.id, input: record.input as ScheduledInstruction, record });
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }
  return found;
}

/** The most recently ended delivery records, so an id that names none of them can be told apart from an old one. */
const endedDeliveries = async (
  tx: Tx,
): Promise<readonly TaskRecord<JsonValue, JsonValue, JsonValue>[]> => {
  const page = await tx.scanTasks(
    { kind: DELIVERY_KIND, status: "terminal", order: "descending" },
    RECENT_ENDED,
  );
  return page.items;
};

/**
 * The abort request the engine's own `Harness.abortTask()` writes, for a task no single caller owns. A tool reaches
 * no Harness and a delivery is not a child of the call that cancels it, so the mark goes through the transaction the
 * commit hands over: the scheduler sees it, runs the delivery's own `abort` handler, and it never runs again.
 */
const requestAbort = (tx: Tx, record: TaskRecord<JsonValue, JsonValue, JsonValue>): void => {
  const { abortReason: _mark, ...marked } = record;
  (tx as unknown as { setTask(value: unknown): void }).setTask({ ...marked, abortRequested: true });
};

/** Whether a live delivery still waits for its time, as the Schedule list tells it: false once it is being carried out. */
export const deliveryWaits = (delivery: LiveDelivery): boolean =>
  scheduledSummary(delivery.record) !== undefined;

/** What a cancel did, in the words the person who asked reads. */
export type ScheduleCancel =
  | {
      readonly kind: "cancelled";
      readonly instruction: string;
      readonly runAt: number;
      readonly recurrence?: ScheduleRecurrence;
    }
  /** Carried out right now: its own run may finish, and its chain ends here. */
  | { readonly kind: "stopped"; readonly successor: boolean }
  | { readonly kind: "already" }
  | { readonly kind: "ran" }
  | { readonly kind: "gone" }
  | { readonly kind: "missing" };

/**
 * Stops one instruction by the id `schedule` reports, in the commit the caller holds. A waiting delivery is abort-marked
 * so it never runs; one being carried out has its chain stopped — the delivery itself finishes, and the successor it
 * would schedule is not created, or is taken back when the run already made it.
 */
export async function cancelScheduledInstruction(tx: Tx, id: string): Promise<ScheduleCancel> {
  const live = await liveDeliveries(tx);
  const delivery = live.find((each) => each.input.id === id);
  if (delivery === undefined) {
    const ended = (await endedDeliveries(tx)).find(
      (record) => (record.input as ScheduledInstruction).id === id,
    );
    if (ended === undefined) return { kind: "missing" };
    return ended.state.outcome?.status === "aborted" ? { kind: "already" } : { kind: "ran" };
  }
  const recurrence = delivery.input.recurrence;
  if (deliveryWaits(delivery)) {
    requestAbort(tx, delivery.record);
    return {
      kind: "cancelled",
      instruction: delivery.input.instruction,
      runAt: delivery.input.runAt,
      ...(recurrence === undefined ? {} : { recurrence }),
    };
  }
  const deliveries = await tx.doc(ScheduleDeliveries);
  const active = deliveries.active.find((each) => each.scheduleId === id);
  if (active?.cancelled === true) return { kind: "already" };
  if (active === undefined) {
    // Reserved for its run but not yet marked: it has delivered nothing, so it stops before it does.
    requestAbort(tx, delivery.record);
    return {
      kind: "cancelled",
      instruction: delivery.input.instruction,
      runAt: delivery.input.runAt,
      ...(recurrence === undefined ? {} : { recurrence }),
    };
  }
  active.cancelled = true;
  const successor = active.successor;
  const next =
    successor === undefined ? undefined : live.find((each) => each.input.id === successor.id);
  if (next !== undefined && deliveryWaits(next)) requestAbort(tx, next.record);
  return { kind: "stopped", successor: next !== undefined };
}

/** What a change did: the same instruction under a new deadline, and the id that now carries it. */
export type ScheduleChange =
  | {
      readonly kind: "changed";
      readonly from: string;
      readonly instruction: string;
      readonly runAt: number;
      readonly recurrence?: ScheduleRecurrence;
    }
  | { readonly kind: "delivering" }
  | { readonly kind: "already" }
  | { readonly kind: "missing" };

/**
 * Moves one instruction's deadline, and its recurrence when a new one is given, in the commit the caller holds. A
 * delivery's input is fixed once created, so the instruction moves to a new delivery: the old one is stopped here and
 * the new one created in the same commit, and the answer says which id carries it now.
 */
export async function changeScheduledInstruction(
  tx: Tx,
  change: {
    readonly scheduleId: string;
    /** The id of the delivery that carries the instruction from now on. */
    readonly id: string;
    readonly runAt: number;
    /** A new recurrence, `keep` for the one it has, or `clear` for an instruction that stops repeating. */
    readonly recurrence: ScheduleRecurrence | "keep" | "clear";
  },
): Promise<ScheduleChange> {
  const live = await liveDeliveries(tx);
  const delivery = live.find((each) => each.input.id === change.scheduleId);
  if (delivery === undefined) {
    const ended = (await endedDeliveries(tx)).find(
      (record) => (record.input as ScheduledInstruction).id === change.scheduleId,
    );
    if (ended === undefined) return { kind: "missing" };
    return ended.state.outcome?.status === "aborted" ? { kind: "already" } : { kind: "missing" };
  }
  // A run racing a change would carry out the old time or the new one: a person is asked to decide first.
  if (!deliveryWaits(delivery)) return { kind: "delivering" };
  const recurrence =
    change.recurrence === "keep"
      ? delivery.input.recurrence
      : change.recurrence === "clear"
        ? undefined
        : change.recurrence;
  const scheduled: ScheduledInstruction = {
    id: change.id,
    conversationId: delivery.input.conversationId,
    instruction: delivery.input.instruction,
    runAt: change.runAt,
    ...(recurrence === undefined ? {} : { recurrence }),
  };
  await tx.createTask(DeliverScheduledInstruction, scheduled, {
    ownership: { kind: "conversation" },
    conversationId: scheduled.conversationId,
    background: true,
  });
  requestAbort(tx, delivery.record);
  return {
    kind: "changed",
    from: change.scheduleId,
    instruction: scheduled.instruction,
    runAt: scheduled.runAt,
    ...(scheduled.recurrence === undefined ? {} : { recurrence: scheduled.recurrence }),
  };
}

const relativeWords = (milliseconds: number): string => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
};

/** When an instruction is next due, in plain words: how far off it is, and the instant it lands on. */
export const describeDeadline = (runAt: number, now: number): string =>
  runAt <= now
    ? `now (${new Date(runAt).toISOString()})`
    : `in ${relativeWords(runAt - now)} (${new Date(runAt).toISOString()})`;

/** How often an instruction repeats, in plain words; `once` for one that does not. */
export const describeCadence = (recurrence: ScheduleRecurrence | undefined): string => {
  if (recurrence === undefined) return "once";
  const { interval, unit } = recurrence.cadence;
  const cadence = interval === 1 ? unit : `${interval} ${unit}s`;
  return `every ${cadence} (${recurrence.timezone})`;
};
