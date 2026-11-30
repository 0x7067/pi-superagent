import {
  defineExtension,
  hook,
  type JsonObject,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { str } from "@earendil-works/pi-schema";
import { firstLinePreview } from "../display-text.ts";
import type { Outward } from "../outward.ts";
import { SandboxExecutionEnv } from "../sandbox/env.ts";
import { resolvePosixPath } from "../sandbox/posix.ts";
import type { Laptops } from "./hub.ts";
import type { LaptopMachine } from "./protocol.ts";

/** The one rule a bot chooses its computer by (ADR 0003), stated where it reads the laptops: in their tools. */
export const LAPTOP_RULE =
  "Use a laptop for what only the laptop has (local files, local sign-ins, local apps), and the cloud computer for " +
  "everything else.";

/** The laptop tools by the cloud computer's tool each one runs elsewhere. */
export const LAPTOP_TOOLS = {
  laptop_bash: "bash",
  laptop_read: "read",
  laptop_write: "write",
  laptop_edit: "edit",
} as const;

export type LaptopToolName = keyof typeof LAPTOP_TOOLS;

export const isLaptopTool = (name: string): name is LaptopToolName => name in LAPTOP_TOOLS;

/**
 * Adds a tool to a bot's stored tool list before the laptop tools, which stay last: their description changes as
 * machines connect and leave, and pi-durable re-declares every tool when a changed one is not at the end of the list.
 */
export function enableBeforeLaptopTools(tools: string[], name: string): void {
  if (tools.includes(name)) return;
  const at = tools.findIndex(isLaptopTool);
  if (at < 0) tools.push(name);
  else tools.splice(at, 0, name);
}

/** A path as the machine reads it: `~` is its home folder, and a relative path starts there. */
export const laptopPath = (home: string, path: string): string =>
  resolvePosixPath(
    home,
    path === "~" ? home : path.startsWith("~/") ? `${home}${path.slice(1)}` : path,
  );

const describeMachine = ({ name, os, shell, home }: LaptopMachine): string =>
  `${name} (${os}; shell ${shell}; home ${home})`;

/** What a bot gets for a call to a machine that is not connected: at once, so it never waits for one. */
export const offlineLine = (machine: string, connected: readonly LaptopMachine[]): string =>
  `${machine} is offline, so nothing ran there. Do what you can on the cloud computer, and tell the person in one ` +
  `line what waits for ${machine}.` +
  (connected.length === 0
    ? ""
    : ` Connected now: ${connected.map(({ name }) => name).join(", ")}.`);

const what: Readonly<Record<LaptopToolName, string>> = {
  laptop_bash: "Runs a command in the person's login shell",
  laptop_read: "Reads a file",
  laptop_write: "Writes a file",
  laptop_edit: "Edits a file",
};

const COMMAND_PREVIEW_LENGTH = 80;

/**
 * What each laptop call does, for its approval card and the rules: every call asks, reads included, since the whole
 * machine is in reach. A rule pre-allows a command or a path by its target.
 */
export function laptopOutward(laptops: () => Laptops | undefined): Outward {
  const home = (machine: string) =>
    laptops()
      ?.machines()
      .find(({ name }) => name === machine)?.home;
  const pathOf = (machine: string, path: string): string => {
    const found = home(machine);
    return found === undefined ? path : laptopPath(found, path);
  };
  const line = (verb: string) => (args: Record<string, unknown>, name: string) => {
    const machine = typeof args.machine === "string" ? args.machine : "";
    if (name === "laptop_bash") {
      const command = typeof args.command === "string" ? args.command : "";
      return {
        kind: "action" as const,
        action: name,
        target: command,
        title: `Run on ${machine}: ${firstLinePreview(command, COMMAND_PREVIEW_LENGTH)}`,
        inputs: [
          { label: "Machine", value: machine },
          { label: "Command", value: command },
        ],
      };
    }
    const path = pathOf(machine, typeof args.path === "string" ? args.path : "");
    const rest = Object.entries(args).filter(([key]) => key !== "machine" && key !== "path");
    return {
      kind: "action" as const,
      action: name,
      target: path,
      title: `${verb} ${path} on ${machine}`,
      inputs: [
        { label: "Machine", value: machine },
        { label: "Path", value: path },
        ...rest.map(([label, value]) => ({
          label,
          value: typeof value === "string" ? value : JSON.stringify(value),
        })),
      ],
    };
  };
  return {
    laptop_bash: line("Run"),
    laptop_read: line("Read"),
    laptop_write: line("Write"),
    laptop_edit: line("Edit"),
  };
}

type Base = ToolRegistration<object, never>;

/**
 * One of the cloud computer's tools on a laptop: pi-durable's own tool, run with the named machine as its environment.
 * Only the model calls it, so every call can wait for the person at the approval gate (a script's call cannot).
 */
function onLaptop(
  name: LaptopToolName,
  base: Base,
  laptops: () => Laptops | undefined,
): ToolRegistration {
  const parameters = base.parameters as {
    readonly properties: Record<string, unknown>;
    readonly required?: readonly string[];
  };
  const machineParameter = str({
    description: "The connected machine to use, by its name as the description lists it",
  });
  return {
    name,
    get description() {
      const machines = laptops()?.machines() ?? [];
      return (
        `${what[name]} on one of the person's own machines (a laptop), named by \`machine\`; otherwise as \`${LAPTOP_TOOLS[name]}\`. ` +
        `${LAPTOP_RULE} Every call asks the person first unless an Auto Review rule allows it, and it uses the ` +
        `machine's own logins and environment, never the workspace's secrets. A machine that is offline answers so at ` +
        `once. ` +
        (machines.length === 0
          ? "No machine is connected now."
          : `Connected now: ${machines.map(describeMachine).join("; ")}.`)
      );
    },
    parameters: {
      ...parameters,
      properties: { machine: machineParameter, ...parameters.properties },
      required: ["machine", ...(parameters.required ?? [])],
    },
    ...(base.structuredOutputSchema === undefined
      ? {}
      : { structuredOutputSchema: base.structuredOutputSchema }),
    ...(base.outputLimits === undefined ? {} : { outputLimits: base.outputLimits }),
    ...(base.replay === undefined ? {} : { replay: base.replay }),
    ...(base.prepareArguments === undefined
      ? {}
      : {
          prepareArguments: (args: unknown) => {
            const { machine, ...rest } =
              typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
            return { ...(base.prepareArguments!(rest) as object), machine };
          },
        }),
    callers: ["model"],
    async execute(args, api, context) {
      const { machine, ...rest } = args as Record<string, unknown> & { machine: string };
      const hub = laptops();
      const port = hub?.port(machine);
      if (port === undefined) throw new Error(offlineLine(machine, hub?.machines() ?? []));
      // Its own commands' keys, so a call run again after a restart waits for the command it started.
      const env = new SandboxExecutionEnv(port, port.root, {}).forCall(
        `${api.conversationId}-${api.callId}`,
      );
      const local =
        typeof rest.path === "string" ? { ...rest, path: laptopPath(port.root, rest.path) } : rest;
      return base.execute(local as never, { ...api, env }, context);
    },
  } as ToolRegistration;
}

/**
 * The laptop connector's tools and their gate (ADR 0003): a bot of the workspace, Main included, runs a command or a
 * file tool on a machine the person connected. A call to a machine that is not connected ends before the approval gate,
 * so nobody is asked about a call that cannot run.
 */
export function createLaptopExtension(laptops: () => Laptops | undefined) {
  const tools = [
    // onLaptop routes each call to its existing command key on the named machine.
    onLaptop("laptop_bash", { ...createBashTool(), replay: "safe" } as Base, laptops),
    onLaptop("laptop_read", createReadTool() as Base, laptops),
    onLaptop("laptop_write", createWriteTool() as Base, laptops),
    onLaptop("laptop_edit", createEditTool() as Base, laptops),
  ];
  const extension = defineExtension({
    name: "laptops",
    tools,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call) => {
          if (!isLaptopTool(call.name)) return undefined;
          const machine = (call.arguments as JsonObject).machine;
          const hub = laptops();
          if (typeof machine === "string" && hub?.port(machine) !== undefined) return undefined;
          return { block: offlineLine(String(machine), hub?.machines() ?? []) };
        },
      }),
    ],
  });
  return { extension, tools, outward: laptopOutward(laptops) };
}
