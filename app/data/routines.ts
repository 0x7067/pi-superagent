import type { Sources } from "../app.contract.d.ts";
import type {
  Acknowledgement,
  ConfirmedCommand,
  SendCommand,
} from "../shared/client/command-acknowledgements.ts";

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
