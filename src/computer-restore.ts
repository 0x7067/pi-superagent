import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Harness } from "@earendil-works/pi-durable";
import { McpServers, relaunchCommandServers } from "./mcp.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import { restoreSkillFiles } from "./skills.ts";
import type { RestoreOutcome } from "./computer.ts";

/**
 * What the session keeps of the workspace's computer, put back on it after a person reset it (src/computer.ts): the
 * skills' files, written from their saved text through the path a save takes, and the bridges of the MCP servers a
 * person added by command, which start again on their ports. A part that fails is reported and leaves the reset done:
 * the skills it could not write are named, for the person to save again, and a server answers its own failure when a
 * bot calls it.
 */
export async function restoreComputer(
  harness: DocumentReader & Pick<Harness, "commit">,
  computer: SandboxPort,
  context: Context,
  report: (what: string, error: unknown) => void,
): Promise<RestoreOutcome> {
  let unrestored: readonly string[] = [];
  try {
    const skills = await restoreSkillFiles(
      harness,
      new SandboxExecutionEnv(computer, computer.root),
      context,
    );
    unrestored = skills.failed;
  } catch (error) {
    report("Writing the skills again after a reset failed", error);
    unrestored = ["the saved skills"];
  }
  try {
    const servers = (await harness.snapshot(McpServers, context))?.servers ?? [];
    await relaunchCommandServers(computer, servers);
  } catch (error) {
    report("Starting the command servers again after a reset failed", error);
  }
  return unrestored.length === 0 ? {} : { unrestored };
}
