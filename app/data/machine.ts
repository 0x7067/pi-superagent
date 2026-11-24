// Settings → Computer: the workspace's computer, and this Mac's laptop connector.
import { type Child, type ChildEvent, processStatus, spawn } from "@exact/child-process";
import type { Result, Sources } from "../app.contract.d.ts";
import { authorized, origin, scopeApi, textOf } from "./http.ts";

/** The workspace's computer as Settings → Computer shows it (src/computer-route.ts). */
type MachineView = Result<"readMachine">;

const emptyMachine = (error = ""): MachineView => ({
  ok: false,
  error,
  used: "",
  total: "",
  percent: 0,
  running: "",
  notice: "",
  unrestored: "",
  serversDown: "",
  laptops: [],
});

/** The person's machines connected now, as the sheet lists them: the name bots pick, then its OS, shell and home. */
const laptopsOf = (value: unknown): MachineView["laptops"] =>
  Array.isArray(value)
    ? value.flatMap((each) => {
        const machine =
          typeof each === "object" && each !== null ? (each as Record<string, unknown>) : {};
        const name = textOf(machine.name);
        if (name === "") return [];
        const detail = [textOf(machine.os), textOf(machine.shell), textOf(machine.home)]
          .filter((part) => part !== "")
          .join(" · ");
        return [{ name, detail }];
      })
    : [];

/** Bytes as src/computer.ts says them: `4.1 GB`, `730.0 MB`, `12 KB`. */
const sizeWords = (bytes: number): string =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1e3)} KB`;

const machineOf = (body: unknown, notice = ""): MachineView => {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const disk =
    typeof record.disk === "object" && record.disk !== null
      ? (record.disk as Record<string, unknown>)
      : undefined;
  const used = typeof disk?.used === "number" ? disk.used : undefined;
  const total = typeof disk?.total === "number" ? disk.total : undefined;
  const error = textOf(record.error);
  return {
    ok: error === "",
    error,
    used: used === undefined || total === undefined ? "" : sizeWords(used),
    total: used === undefined || total === undefined ? "" : sizeWords(total),
    percent:
      used === undefined || total === undefined || total <= 0
        ? 0
        : Math.round((used / total) * 100),
    running: record.running === "recover" || record.running === "reset" ? record.running : "",
    notice,
    unrestored: "",
    serversDown: "",
    laptops: laptopsOf(record.laptops),
  };
};

/** The computer's disk and the action under way. */
const readMachine = async (token: string, scope: string): Promise<MachineView> => {
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/machine`, {
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return emptyMachine(
        textOf((body as { error?: unknown })?.error) || "Could not read the computer.",
      );
    return machineOf(body);
  } catch {
    return emptyMachine("Could not reach the session.");
  }
};

/** Recovers or resets the computer, then reads it again: the sheet shows what the action did and the disk after it. */
const controlMachine = async (
  token: string,
  scope: string,
  action: string,
): Promise<MachineView> => {
  if (action !== "recover" && action !== "reset") return emptyMachine("Choose Recover or Reset.");
  try {
    const response = await fetch(`${origin}${scopeApi(scope)}/machine/${action}`, {
      method: "POST",
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    const record =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (!response.ok || record.ok !== true)
      return emptyMachine(textOf(record.error) || "The computer was not changed.");
    const ended = typeof record.ended === "number" ? record.ended : 0;
    const unrestored = Array.isArray(record.unrestored)
      ? record.unrestored.filter((each): each is string => typeof each === "string")
      : [];
    const serversDown = Array.isArray(record.serversDown)
      ? record.serversDown.filter((each): each is string => typeof each === "string")
      : [];
    const notice =
      action === "reset"
        ? unrestored.length === 0
          ? "Reset: the computer was erased, its saved skills written back."
          : "Reset: the computer was erased."
        : `Recovered: ${ended === 1 ? "1 command, shell or server" : `${ended} commands, shells and servers`} ended, and the files stayed.`;
    const after = await readMachine(token, scope);
    return {
      ...after,
      notice,
      unrestored: unrestored.join(", "),
      serversDown: serversDown.join(", "),
    };
  } catch {
    return emptyMachine("Could not reach the session.");
  }
};

/** What this Mac's connector is doing, as the sheet says it. */
type LaptopLinkView = Result<"connectLaptop">;

/**
 * The laptop connector as the Mac app runs it (ADR 0003): Node from the person's PATH fetches the workspace's own
 * src/laptop/connector.mjs with the device token and runs it, so the CLI and the app are one connector speaking one
 * protocol. The settings go in on stdin, never in an argument or the environment, and the child keeps the app's own
 * environment: nothing of the workspace's reaches what it runs. A drop restarts it; a refusal (exit 1) or a usage
 * error (exit 2) stops it until the person turns it on again.
 */
const CONNECTOR_BOOT = `
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { url, token, workspace } = JSON.parse(input);
const target = new URL(url);
const loopback = target.hostname === "localhost" || target.hostname.endsWith(".localhost") || target.hostname === "[::1]" || /^127\\.\\d+\\.\\d+\\.\\d+$/.test(target.hostname);
if (target.protocol === "http:" && !loopback) {
  console.error("The device token goes over https only: use the workspace's https:// address.");
  process.exit(2);
}
let source;
try {
  const response = await fetch(new URL("/api/devices/laptop.mjs", url), { headers: { Authorization: "Bearer " + token } });
  if (!response.ok) {
    console.error("The workspace refused the connector: HTTP " + response.status + ".");
    process.exit(response.status === 401 || response.status === 403 ? 1 : 3);
  }
  source = await response.text();
} catch (error) {
  console.error("Could not reach the workspace: " + (error?.cause?.code ?? error?.message ?? error) + ".");
  process.exit(3);
}
const connector = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
await connector.main(workspace ? [url, "--workspace", workspace] : [url], { ...process.env, PI_SUPERAGENT_TOKEN: token });
`;

/** The last thing the running connector said, kept across its events. */
let laptopSaid: { state: string; line: string } = { state: "connecting", line: "" };

const laptopEvent = (
  settings: { url: string; token: string; workspace: string },
  event: ChildEvent,
  child: Child,
): LaptopLinkView => {
  const text = (data: string | ArrayBuffer) =>
    (typeof data === "string" ? data : new TextDecoder().decode(data)).trim();
  switch (event.type) {
    case "spawn":
      child.write(`${JSON.stringify(settings)}\n`);
      child.end();
      laptopSaid = { state: "connecting", line: "" };
      break;
    case "stdout": {
      const said = text(event.data);
      const connected = /Connected to \S+ as ([^\s]+)\./u.exec(said);
      if (connected !== null)
        laptopSaid = { state: "connected", line: `Connected as ${connected[1]}.` };
      else if (said.startsWith("Disconnected")) laptopSaid = { state: "connecting", line: said };
      else if (said.startsWith("The workspace refused"))
        laptopSaid = { state: "stopped", line: said };
      break;
    }
    case "stderr": {
      const said = text(event.data).split("\n").at(-1) ?? "";
      if (said !== "") laptopSaid = { ...laptopSaid, line: said };
      break;
    }
    case "exit":
      laptopSaid =
        event.code === 1 || event.code === 2
          ? { state: "stopped", line: laptopSaid.line || "The connector stopped." }
          : { state: "connecting", line: laptopSaid.line };
      break;
    case "error":
      laptopSaid = {
        state: "failed",
        line: `Could not start Node ${event.message ? `(${event.message})` : ""}: install Node 22 or newer.`,
      };
      break;
    default:
      break;
  }
  return { available: true, ...laptopSaid };
};

/** Starts this Mac's connector while the person keeps it on; elsewhere, says it cannot. */
const connectLaptop = (
  on: boolean,
  token: string,
  scope: string,
): LaptopLinkView | Promise<LaptopLinkView> => {
  if (!processStatus().available) return { available: false, state: "off", line: "" };
  if (!on || token === "") return { available: true, state: "off", line: "" };
  const settings = { url: origin, token, workspace: scope.startsWith("ws:") ? scope.slice(3) : "" };
  return spawn("path:node", ["--input-type=module", "-e", CONNECTOR_BOOT], {
    encoding: "utf8",
    exactRestart: { when: "always", delay: 1000, maxDelay: 30_000, preventExitStatus: [1, 2] },
    exactStream: (event, child) => laptopEvent(settings, event, child),
  });
};

export const machineSources = {
  readMachine: ([token, scope]) => readMachine(token, scope),
  controlMachine: ([token, scope, action]) => controlMachine(token, scope, action),
  connectLaptop: ([on, token, scope]) => connectLaptop(on, token, scope),
} satisfies Partial<Sources>;
