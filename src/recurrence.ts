// Calendar rules and descriptions for scheduled routines, shared by the Worker and App.

import { isRecord } from "./record.ts";

/** The days of the week a routine can be restricted to, Monday first, as a recurrence stores them. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const WEEKDAY_NAMES: Readonly<Record<Weekday, string>> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

/** Which named group a set of days is: all seven, Monday to Friday, the weekend, or none of them. */
const daysGroup = (days: readonly Weekday[]): "all" | "weekdays" | "weekends" | undefined => {
  const has = (each: readonly Weekday[]) =>
    new Set(days).size === each.length && each.every((day) => days.includes(day));
  if (has(WEEKDAYS)) return "all";
  if (has(["mon", "tue", "wed", "thu", "fri"])) return "weekdays";
  if (has(["sat", "sun"])) return "weekends";
  return undefined;
};

/** The listed days by their short names, Monday first: `Mon, Wed, Fri`. */
const dayNames = (days: readonly Weekday[]): string =>
  WEEKDAYS.filter((day) => days.includes(day))
    .map((day) => WEEKDAY_NAMES[day])
    .join(", ");

/** The days a routine runs on, as a row's label starts: `Weekdays`, `Weekends`, `Every day`, `Mon, Wed, Fri`. */
export function daysLabel(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "Every day";
  if (group === "weekdays") return "Weekdays";
  if (group === "weekends") return "Weekends";
  return dayNames(days);
}

/** The days a routine runs on, inside a sentence: `every day`, `on weekdays`, `on Mon, Wed, Fri`. */
function daysPhrase(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "every day";
  if (group === "weekdays") return "on weekdays";
  if (group === "weekends") return "on weekends";
  return `on ${dayNames(days)}`;
}

/**
 * The days as a summary's `every` reads after `Every `, for a client that predates `days`: `weekday`, `weekend day`,
 * `day`, `Mon, Wed, Fri`.
 */
function daysEvery(days: readonly Weekday[]): string {
  const group = daysGroup(days);
  if (group === "all") return "day";
  if (group === "weekdays") return "weekday";
  if (group === "weekends") return "weekend day";
  return dayNames(days);
}

/** A non-empty list of distinct days of the week. */
export const isWeekdays = (value: unknown): value is Weekday[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  new Set(value).size === value.length &&
  value.every((day) => (WEEKDAYS as readonly unknown[]).includes(day));

export const RECURRENCE_UNITS = ["minute", "hour", "day", "week", "month"] as const;
export const MAX_RECURRENCE_INTERVAL = 10_000;

type ScheduleCadence = {
  readonly unit: (typeof RECURRENCE_UNITS)[number];
  readonly interval: number;
};

const MIN_RECURRENCE_MINUTES = 5;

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

type ParsedRecurrence =
  | { readonly ok: true; readonly recurrence: ScheduleRecurrence }
  | { readonly ok: false; readonly reason: string };

/** Validate a recurrence entering the system. Stored schedules keep their timezone and wall-clock time. */
export function parseRecurrence(value: unknown, source: "new" | "stored"): ParsedRecurrence {
  if (!isRecord(value) || !isRecord(value.cadence))
    return { ok: false, reason: "recurrence must have a cadence" };
  const { cadence, timezone, days, time } = value;
  const unit = RECURRENCE_UNITS.find((known) => known === cadence.unit);
  const { interval } = cadence;
  if (unit === undefined)
    return {
      ok: false,
      reason: `recurrence.cadence.unit must be one of ${RECURRENCE_UNITS.join(", ")}`,
    };
  if (
    typeof interval !== "number" ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > MAX_RECURRENCE_INTERVAL
  )
    return {
      ok: false,
      reason: `recurrence.cadence.interval must be an integer from 1 to ${MAX_RECURRENCE_INTERVAL}`,
    };
  if (unit === "minute" && interval < MIN_RECURRENCE_MINUTES)
    return {
      ok: false,
      reason: `A recurring instruction repeats at most every ${MIN_RECURRENCE_MINUTES} minutes; ask for an interval of ${MIN_RECURRENCE_MINUTES} minutes or more`,
    };
  if (typeof timezone !== "string")
    return { ok: false, reason: "recurrence.timezone must be a valid IANA timezone" };
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return { ok: false, reason: "recurrence.timezone must be a valid IANA timezone" };
  }
  if (days === undefined)
    return { ok: true, recurrence: { cadence: { unit, interval }, timezone } };
  if (!isWeekdays(days))
    return {
      ok: false,
      reason: `recurrence.days must list at least one of ${WEEKDAYS.join(", ")}, each once`,
    };
  if (time !== undefined && (typeof time !== "string" || !WALL_TIME.test(time)))
    return { ok: false, reason: "recurrence.time must be a local time such as 08:00" };
  if (unit !== "day" || interval !== 1)
    return {
      ok: false,
      reason:
        'recurrence.days names the days it runs on, so it needs cadence {"unit": "day", "interval": 1}; drop days to repeat every ' +
        `${interval} ${unit}${interval === 1 ? "" : "s"}, or schedule one weekly instruction per day for a longer cycle`,
    };
  return {
    ok: true,
    recurrence: copyRecurrence({
      cadence: { unit, interval },
      timezone: source === "new" ? canonical : timezone,
      days,
      // The schedule tool derives its wall-clock time from the deadline.
      ...(source === "stored" && time !== undefined ? { time } : {}),
    }),
  };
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

// Date.UTC treats years 0–99 as 1900–1999. Preserve the full calendar year even across rollovers.
const localEpoch = (value: LocalDateTime): number => {
  const date = new Date(0);
  date.setUTCFullYear(value.year, value.month - 1, value.day);
  const epoch = date.setUTCHours(value.hour, value.minute, value.second, value.millisecond);
  if (!Number.isSafeInteger(epoch))
    throw new Error("recurrence deadline is outside the safe range");
  return epoch;
};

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
  const date = new Date(localEpoch({ ...value, day: value.day + days }));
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
  WEEKDAYS[(new Date(localEpoch(value)).getUTCDay() + 6) % 7]!;

const addMonths = (value: LocalDateTime, months: number): LocalDateTime => {
  const monthIndex = value.year * 12 + value.month - 1 + months;
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  const lastDay = new Date(localEpoch({ ...value, year, month: month + 1, day: 0 })).getUTCDate();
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

/** The cadence fields of a routine row. Older clients read the fallback label in `every`. */
export function recurrenceSummary(recurrence: ScheduleRecurrence | undefined, runAt: number) {
  if (recurrence?.days === undefined) {
    const cadence = recurrence?.cadence;
    return cadence === undefined
      ? {}
      : { every: cadence.interval === 1 ? cadence.unit : `${cadence.interval} ${cadence.unit}s` };
  }
  const { days, time, timezone } = recurrence;
  const at = localDateTime(runAt, timezone);
  return {
    every: daysEvery(days),
    days: [...days],
    time: time ?? wallTimeOf(at),
    timezone,
  };
}

/** Relative and local wall-clock deadline for a person's routine listing. */
export function scheduledDeadlineWords(runAt: number, now: number, timezone: string): string {
  return `${untilWords(runAt, now)}, on ${deadlineWords(runAt, timezone)}`;
}

const SCHEDULED_INSTRUCTION_PREFIX = "Scheduled instruction due now: ";
const RECURRENCE_NOTE_PREFIX = "\n\nThis instruction recurs.";
const TRIAL_NOTE =
  "\n\nThis is a one-time test of the existing routine. Carry it out once and leave its schedule in place.";

/** Input submitted when a scheduled instruction is due. Self-contained; no system-prompt support needed. */
export function formatScheduledInstruction(scheduled: {
  readonly id: string;
  readonly instruction: string;
  readonly trial?: true;
  readonly recurrence?: {
    readonly cadence: ScheduleCadence;
    readonly timezone: string;
    readonly days?: readonly Weekday[];
    readonly time?: string;
  };
}): string {
  const text = `${SCHEDULED_INSTRUCTION_PREFIX}${scheduled.instruction}`;
  if (scheduled.trial) return `${text}${TRIAL_NOTE}`;
  if (scheduled.recurrence === undefined) return text;
  const {
    cadence: { interval, unit },
    days,
    time,
  } = scheduled.recurrence;
  const repeats =
    days === undefined
      ? `every ${interval} ${unit}${interval === 1 ? "" : "s"}`
      : `${daysPhrase(days)}${time === undefined ? "" : ` at ${time}`}`;
  return `${text}${RECURRENCE_NOTE_PREFIX} It repeats ${repeats} in ${scheduled.recurrence.timezone}. Its next occurrence is already scheduled, so nothing has to be scheduled to keep it going. Carry it out, then end this check by calling nothing_to_report on its own, or by replying when there is something to tell. A check that must look again may schedule a follow-up of itself instead: two in a run and three in a chain at most, because work nobody asked for must not multiply.`;
}

/** The instruction text of a scheduled delivery input, or `undefined` for ordinary input. */
export function parseScheduledInstruction(content: string): string | undefined {
  if (!content.startsWith(SCHEDULED_INSTRUCTION_PREFIX)) return undefined;
  const text = content.slice(SCHEDULED_INSTRUCTION_PREFIX.length);
  if (text.endsWith(TRIAL_NOTE)) return text.slice(0, -TRIAL_NOTE.length);
  const note = text.lastIndexOf(RECURRENCE_NOTE_PREFIX);
  return note === -1 ? text : text.slice(0, note);
}
