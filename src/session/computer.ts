// The workspace's computer as Settings → Computer shows and controls it: its disk, the person's connected machines, and
// a recovery or reset (src/computer.ts, src/computer-route.ts).
import type { ComputerAction, ComputerOutcome, ComputerView, RestoreOutcome } from "../computer.ts";
import type { SessionHost } from "./host.ts";

/** What the main conversation hears when a person recovered or reset the computer: its bots learn why work stopped. */
const computerLine = (
  action: ComputerAction,
  by: string,
  outcome: { readonly ended?: number } & RestoreOutcome,
): string => {
  const { ended, unrestored = [], serversDown = [] } = outcome;
  if (action === "recover")
    return `The computer was recovered by ${by}: ${ended === 1 ? "1 command, shell or server" : `${ended ?? 0} commands, shells and servers`} running on it ended, and its files stayed.`;
  const skills =
    unrestored.length === 0
      ? "its saved skills were written back"
      : `these saved skills could not be written back and need saving again: ${unrestored.join(", ")}`;
  const servers =
    serversDown.length === 0
      ? ""
      : ` No response after reset from ${serversDown.join(", ")}. Try Refresh tools in Connect apps. If it still fails, fix or re-add the connector.`;
  return `The computer was reset by ${by}: it was erased, files and installed tools included, and ${skills}.${servers}`;
};

/** The computer as Settings → Computer shows it: its disk, and a recovery or reset under way. */
export async function computerView(host: SessionHost): Promise<ComputerView> {
  return { ...(await host.computer.view()), laptops: host.laptops.machines() };
}

/**
 * Recovers or resets the workspace's computer (src/computer.ts), one at a time, and says so in the main conversation.
 * The conversations, the browser's sign-ins and the workspace's apps are outside the computer and stay as they were.
 */
export async function controlComputer(
  host: SessionHost,
  input: { readonly action: ComputerAction; readonly by: string },
): Promise<ComputerOutcome> {
  const outcome =
    input.action === "recover"
      ? await host.computer.recover()
      : await host.computer.reset(`reset by ${input.by} in Settings`);
  if (outcome.ok) await host.machineLine(computerLine(input.action, input.by, outcome));
  return outcome;
}
