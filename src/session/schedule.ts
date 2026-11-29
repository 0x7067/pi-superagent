// A person's controls of the routines from Activity: a test run, a cancel, a pause and a resume (src/schedule.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InvalidClientCommand } from "../protocol.ts";
import {
  cancelInstruction,
  pauseInstruction,
  resumeInstruction,
  testInstruction,
} from "../schedule.ts";
import { answer, type CommandHandler, type CommandHandlers } from "./host.ts";

/**
 * A person's cancel from Activity, the same stop the agent's cancel_schedule makes: the delivery's task ends through its
 * abort protocol, and the list a person sees loses the row as that commit publishes. A pause and a resume are the
 * agent's own too, each one commit, and the row's mark follows the paused document.
 */
const control: CommandHandler<"schedule.cancel" | "schedule.pause" | "schedule.resume"> = async (
  host,
  socket,
  command,
) => {
  const target =
    command.routineId === undefined ? command.scheduleId : { routineId: command.routineId };
  if (command.type === "schedule.cancel") {
    await cancelInstruction(host.harness, target, BACKGROUND_CONTEXT);
  } else if (command.type === "schedule.pause") {
    await host.harness.commit((tx) => pauseInstruction(tx, target), BACKGROUND_CONTEXT);
  } else {
    const now = Date.now();
    await host.harness.commit((tx) => resumeInstruction(tx, target, now), BACKGROUND_CONTEXT);
    await host.arm({ ...host.harness.wake(), active: true });
  }
  answer(host, socket, command);
};

export const scheduleCommands: Pick<
  CommandHandlers,
  "schedule.test" | "schedule.cancel" | "schedule.pause" | "schedule.resume"
> = {
  "schedule.test": async (host, socket, command) => {
    const outcome = await host.harness.commit(
      (tx) => testInstruction(tx, command.scheduleId, Date.now()),
      BACKGROUND_CONTEXT,
    );
    if (outcome === "missing") throw new InvalidClientCommand("This routine is no longer here");
    if (outcome === "already")
      throw new InvalidClientCommand("A test of this routine is already running");
    await host.arm({ ...host.harness.wake(), active: true });
    answer(host, socket, command);
  },
  "schedule.cancel": (host, socket, command) => control(host, socket, command),
  "schedule.pause": (host, socket, command) => control(host, socket, command),
  "schedule.resume": (host, socket, command) => control(host, socket, command),
};
