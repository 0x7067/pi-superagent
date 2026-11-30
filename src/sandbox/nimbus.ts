import {
  Nimbus,
  type NimbusConfig,
  type NimbusFileStat,
  type NimbusSandbox,
} from "@nimbus-sh/sdk/sandbox";
import type {
  SandboxExecOptions,
  SandboxPort,
  SandboxProvider,
  SandboxServers,
  SandboxStat,
} from "./port.ts";
import { fileRuns } from "./runs.ts";

const SANDBOX_ROOT = "/home/user";
/** Namespace of the agent's sandboxes in Nimbus. */
const NIMBUS_TENANT = "superagent";
const NIMBUS_SUBJECT = "agent";

/** Start with Python available to shell tools. Other approved runtimes can be installed when a task needs them. */
export const NIMBUS_CONFIG: NimbusConfig = {
  sandboxes: {
    default: {
      root: SANDBOX_ROOT,
      runtimes: {
        preinstall: ["python"],
        onDemand: true,
        allow: ["node", "bun", "npm", "git", "python", "ruby", "clang", "shell"],
      },
      tools: { namespace: "sandbox", kind: "sandbox" },
    },
  },
};

/**
 * Sandboxes in this Worker's own Nimbus (`Nimbus.fromEnv`), one per id. `namespace` is the `NimbusSession` binding,
 * whose objects serve their sandbox's ports on `/port/<n>/` to the host that holds it.
 */
export function nimbusSandboxes(
  nimbus: Nimbus,
  namespace: DurableObjectNamespace,
): SandboxProvider {
  return (id) => {
    let sandbox: NimbusSandbox | undefined;
    const open = (): NimbusSandbox =>
      (sandbox ??= nimbus.sandbox(id, {
        tenant: NIMBUS_TENANT,
        subject: NIMBUS_SUBJECT,
        root: SANDBOX_ROOT,
      }));
    const port: SandboxPort = {
      id: `nimbus:${id}`,
      root: SANDBOX_ROOT,
      exec: async (command, options) => {
        const result = await open().exec(command, execOptions(options));
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      },
      readBytes: async (path) => open().files.readBytes(path),
      write: async (path, content) => {
        const files = open().files;
        const parent = path.slice(0, path.lastIndexOf("/"));
        if (parent !== "") await files.mkdir(parent);
        await files.write(path, content);
      },
      mkdir: async (path, mode) => open().files.mkdir(path, { recursive: true, mode }),
      stat: async (path) => statOf(await open().files.stat(path)),
      list: async (path) => {
        const files = open().files;
        if ((await files.stat(path))?.type !== "directory") return null;
        const entries = await files.list(path);
        const listed = await Promise.all(
          entries.map(async ({ name }) => {
            // lstat, so a link is listed as one and nothing outside the directory is read through it.
            const stat = statOf(await files.lstat(`${path === "/" ? "" : path}/${name}`));
            return stat === null ? [] : [{ name, ...stat }];
          }),
        );
        return listed.flat();
      },
      destroy: async (reason) => {
        await open().destroy({ reason });
      },
      recover: async () => {
        const box = open();
        // The named shells a person or a bot opened go first, so none of them starts another command meanwhile; the
        // session's own shell has no name and stays.
        const terminals = await box.terminals.list();
        await Promise.all(
          terminals.flatMap(({ name }) => (name === null ? [] : [box.terminals.close(name)])),
        );
        const running = (await box.processes.list()).filter(({ endTime }) => endTime === null);
        const ended = await Promise.all(
          running.map(async ({ pid }) => (await box.processes.kill(pid)).ok),
        );
        return ended.filter(Boolean).length;
      },
    };
    const servers: SandboxServers = {
      // Nimbus keeps a server it started durable: it starts it again when it fails, and after a reset on the first
      // request to its port.
      reserve: async (owner, port) => {
        try {
          await open().ports.ensureDurableApp({ owner, preferredPort: port });
          return true;
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes(
              `port reservation conflict: port ${port} is held by another owner or listener`,
            )
          )
            return false;
          throw error;
        }
      },
      start: async (command, owner) => {
        await open().startProcess(command, { execId: owner, restart: "on-failure" });
      },
      release: async (owner) => {
        const box = open();
        // A bridge has its launch tag before listening and adopting the reservation.
        const starting = (await box.processes.list()).filter(
          ({ execId, endTime }) => execId === owner && endTime === null,
        );
        await Promise.all(starting.map(({ pid }) => box.processes.kill(pid)));
        return (await box.ports.removeDurableApp(owner)).removed;
      },
      listening: async (owner) =>
        (await open().ports.list())
          .filter(({ execId }) => owner === undefined || execId === owner)
          .map(({ port: listened }) => listened),
      // Ends the server for good: it is killed, and its record goes, so no reset starts it again. Nimbus refuses to
      // remove a port nothing listens on, which has nothing to stop.
      stop: async (listened) => {
        if (!(await open().ports.list()).some(({ port: each }) => each === listened)) return false;
        return (await open().apps.remove({ port: listened })).removed;
      },
      fetch: async (listened, request) => {
        const url = new URL(request.url);
        // The session object's own route to a port: a binding's caller is trusted, so no capability is asked.
        const stub = namespace.getByName(`${NIMBUS_TENANT}:${NIMBUS_SUBJECT}:${id}`);
        return stub.fetch(
          new Request(`http://nimbus/port/${listened}${url.pathname}${url.search}`, request),
        );
      },
    };
    return {
      ...port,
      servers,
      // A started process belongs to the sandbox, not to the call that started it: it runs on when that call ends.
      runs: fileRuns(port, {
        start: async (command, options) =>
          String((await open().startProcess(command, execOptions(options))).pid),
        running: async (handle) =>
          (await open().processes.list()).some(
            (process) => process.pid === Number(handle) && process.endTime === null,
          ),
      }),
    };
  };
}

const statOf = (stat: NimbusFileStat | null): SandboxStat | null => {
  if (stat === null) return null;
  const kind: SandboxStat["kind"] =
    stat.type === "directory" ? "directory" : stat.type === "symlink" ? "symlink" : "file";
  return { kind, size: stat.size, mtimeMs: stat.mtime };
};

const execOptions = (options: SandboxExecOptions | undefined) => ({
  ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
  ...(options?.env === undefined ? {} : { env: { ...options.env } }),
  ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
});
