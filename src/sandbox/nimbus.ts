import { Nimbus, type NimbusSandbox } from "@nimbus-sh/sdk/sandbox";
import type { SandboxPort, SandboxProvider, SandboxStat } from "./port.ts";

export interface NimbusConnection {
  /** Base URL of the Nimbus Worker. */
  readonly endpoint: string;
  /** Mints a bearer token for `NIMBUS_TENANT` and `NIMBUS_SUBJECT`; the Nimbus Worker verifies it. */
  readonly token: () => Promise<string>;
  /** Routes requests to the Nimbus Worker, for example a service binding's `fetch`. */
  readonly fetch?: typeof fetch;
}

const SANDBOX_ROOT = "/home/user";
/** Namespace of the agent's sandboxes on the Nimbus deployment; a token names the same pair. */
export const NIMBUS_TENANT = "superagent";
export const NIMBUS_SUBJECT = "agent";

/** Sandboxes on a Nimbus deployment, one per id, reached through its authenticated remote API. */
export function nimbusSandboxes(connection: NimbusConnection): SandboxProvider {
  return (id) => {
    let sandbox: Promise<NimbusSandbox> | undefined;
    const open = (): Promise<NimbusSandbox> =>
      (sandbox ??= connection.token().then((token) =>
        Nimbus.connect({
          endpoint: connection.endpoint,
          token,
          ...(connection.fetch === undefined ? {} : { fetch: connection.fetch }),
        }).sandbox(id, { tenant: NIMBUS_TENANT, subject: NIMBUS_SUBJECT, root: SANDBOX_ROOT }),
      ));
    const port: SandboxPort = {
      id: `nimbus:${id}`,
      root: SANDBOX_ROOT,
      exec: async (command, options) => {
        const result = await (
          await open()
        ).exec(command, {
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options?.env === undefined ? {} : { env: { ...options.env } }),
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      },
      readBytes: async (path) => (await open()).files.readBytes(path),
      write: async (path, content) => {
        const files = (await open()).files;
        const parent = path.slice(0, path.lastIndexOf("/"));
        if (parent !== "") await files.mkdir(parent);
        await files.write(path, content);
      },
      stat: async (path) => {
        const stat = await (await open()).files.stat(path);
        if (stat === null) return null;
        const kind: SandboxStat["kind"] =
          stat.type === "directory" ? "directory" : stat.type === "symlink" ? "symlink" : "file";
        return { kind, size: stat.size, mtimeMs: stat.mtime };
      },
      destroy: async (reason) => {
        await (await open()).destroy({ reason });
      },
    };
    return port;
  };
}
