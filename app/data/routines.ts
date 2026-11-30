import { daysLabel } from "../shared/recurrence.ts";
import type { Result, Sources } from "../app.contract.d.ts";
import type {
  Acknowledgement,
  ConfirmedCommand,
  SendCommand,
} from "../shared/client/command-acknowledgements.ts";
import { type ScheduledRun, type ScheduledSummary } from "../shared/protocol.ts";

type RoutineSources = Pick<Sources, "testSchedule" | "cancelSchedule" | "pauseSchedule">;

export const routineSources = (commands: {
  send: (workspace: string, command: SendCommand) => Acknowledgement;
  confirm: (workspace: string, command: ConfirmedCommand) => Promise<Acknowledgement>;
}): RoutineSources => ({
  testSchedule: ([workspace, scheduleId]) =>
    commands.confirm(workspace, { type: "schedule.test", scheduleId }),
  // Activity and Details update when the Worker sends the committed schedule.
  cancelSchedule: ([workspace, scheduleId, routineId]) =>
    commands.send(workspace, { type: "schedule.cancel", scheduleId, routineId }),
  pauseSchedule: ([workspace, scheduleId, routineId, pause]) =>
    commands.send(workspace, {
      type: pause ? "schedule.pause" : "schedule.resume",
      scheduleId,
      routineId,
    }),
});

/** A scheduled row's cadence: `Once`, `Every 2 weeks`, or a routine on chosen days, `Weekdays at 08:00`. */
const cadenceOf = ({ every, days, time }: ScheduledSummary): string =>
  days !== undefined && time !== undefined
    ? `${daysLabel(days)} at ${time}`
    : every === undefined
      ? "Once"
      : `Every ${every}`;

/**
 * A routine's timezone as this host's own Intl spells it (`Asia/Calcutta` or `Asia/Kolkata`), so it compares with the
 * viewer's `time.timeZone` here rather than as the Worker spelled it; empty for an instruction with none.
 */
const canonicalZone = (timezone: string | undefined): string => {
  if (timezone === undefined) return "";
  try {
    return new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return timezone;
  }
};

/** How a run went, in the words its row shows: a failed run says why. */
const runLabelOf = (run: ScheduledRun): string =>
  run.outcome === "running"
    ? "Running"
    : run.outcome === "succeeded"
      ? "Succeeded"
      : run.reason === undefined || run.reason === ""
        ? "Failed"
        : `Failed: ${run.reason}`;

/** Projects the scheduled routines shown by Activity and Details. */
export const scheduledView = (
  scheduled: readonly ScheduledSummary[],
): Result<"follow">["scheduled"] =>
  scheduled.map((each) => {
    const timezone = canonicalZone(each.timezone);
    return {
      id: each.id,
      title: each.title,
      nextAt: each.nextAt,
      cadence: cadenceOf(each),
      timezone,
      zone:
        timezone === ""
          ? ""
          : `${(timezone.split("/").at(-1) ?? timezone).replaceAll("_", " ")} time`,
      paused: each.paused === true,
      routine: each.routine,
      conversation: each.conversationId ?? 0,
      instruction: each.instruction ?? each.title,
      runs: (each.runs ?? []).map((run) => ({
        id: run.id,
        at: run.at,
        outcome: run.outcome,
        label: runLabelOf(run),
      })),
    };
  });
