import { Nimbus, type NimbusConfig, type NimbusSandbox } from "@nimbus-sh/sdk/sandbox";
import type { SandboxExecOptions, SandboxPort, SandboxProvider, SandboxStat } from "./port.ts";
import { fileRuns } from "./runs.ts";

const SANDBOX_ROOT = "/home/user";
/** Namespace of the agent's sandboxes in Nimbus. */
const NIMBUS_TENANT = "superagent";
const NIMBUS_SUBJECT = "agent";

/** The sandbox profile: tools install on first use, and only these runtimes may. */
export const NIMBUS_CONFIG: NimbusConfig = {
  sandboxes: {
    default: {
      root: SANDBOX_ROOT,
      runtimes: {
        preinstall: [],
        onDemand: true,
        allow: ["node", "bun", "npm", "git", "python", "ruby", "clang", "shell"],
      },
      tools: { namespace: "sandbox", kind: "sandbox" },
    },
  },
};

/** Sandboxes in this Worker's own Nimbus (`Nimbus.fromEnv`), one per id. */
export function nimbusSandboxes(nimbus: Nimbus): SandboxProvider {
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
      stat: async (path) => {
        const stat = await open().files.stat(path);
        if (stat === null) return null;
        const kind: SandboxStat["kind"] =
          stat.type === "directory" ? "directory" : stat.type === "symlink" ? "symlink" : "file";
        return { kind, size: stat.size, mtimeMs: stat.mtime };
      },
      destroy: async (reason) => {
        await open().destroy({ reason });
      },
    };
    return {
      ...port,
      // A started process belongs to the sandbox, not to the call that started it: it runs on when that call ends.
      runs: fileRuns(port, {
        start: async (command, options) =>
          String((await open().startProcess(command, execOptions(options))).pid),
        running: async (handle) => {
          try {
            return (await open().processes.logs(Number(handle), { bytes: 1 })).exit === null;
          } catch {
            // A process the sandbox no longer knows, as after its reset, does not run.
            return false;
          }
        },
      }),
    };
  };
}

const execOptions = (options: SandboxExecOptions | undefined) => ({
  ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
  ...(options?.env === undefined ? {} : { env: { ...options.env } }),
  ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
});
