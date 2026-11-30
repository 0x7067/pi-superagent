import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Harness } from "@earendil-works/pi-durable";
import { readApps, serversOf } from "./apps.ts";
import { CATALOG } from "./catalog.ts";
import { type McpPort, relaunchCommandServers } from "./mcp.ts";
import { SandboxExecutionEnv } from "./sandbox/env.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import { restoreSkillFiles } from "./skills.ts";
import type { RestoreOutcome } from "./computer.ts";

/**
 * What the session keeps of the workspace's computer, put back on it after a person reset it (src/computer.ts): the
 * skills' files, written from their saved text through the path a save takes, and the bridges of the MCP servers a
 * person added by command, which start again on their ports and are asked for their tools (`mcp`). A part that fails
 * leaves the reset done and is named: the skills it could not write, for the person to save again, and the servers
 * that did not answer in time, so the person can refresh their tools in Connect apps.
 */
export async function restoreComputer(
  harness: DocumentReader & Pick<Harness, "commit">,
  computer: SandboxPort,
  context: Context,
  mcp: McpPort,
  report: (what: string, error: unknown) => void,
  wait?: (ms: number) => Promise<void>,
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
  let serversDown: readonly string[] = [];
  try {
    const apps = await readApps(harness, context);
    const titles = new Map(apps.map(({ id, title }) => [id, title]));
    const failed = await relaunchCommandServers(computer, serversOf(apps, CATALOG), mcp, wait);
    serversDown = failed.map((id) => titles.get(id) ?? id);
  } catch (error) {
    report("Starting the command servers again after a reset failed", error);
    serversDown = ["the MCP servers added by command"];
  }
  return {
    ...(unrestored.length === 0 ? {} : { unrestored }),
    ...(serversDown.length === 0 ? {} : { serversDown }),
  };
}
