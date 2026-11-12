import type {
  SandboxExecOptions,
  SandboxExecResult,
  SandboxPort,
  SandboxProvider,
} from "../src/sandbox/port.ts";

export type ExecCall = {
  readonly sandboxId: string;
  readonly command: string;
} & SandboxExecOptions;

/** Sandboxes held in memory: files in a map per sandbox id, commands answered by `run`. */
export class MemorySandboxes {
  readonly files = new Map<string, Map<string, Uint8Array>>();
  readonly calls: ExecCall[] = [];
  readonly destroyed: string[] = [];
  /** Kind each sandbox id was opened as. */
  readonly kinds = new Map<string, string>();
  /** Clones and pushes made through the host-side git transport of Linux sandboxes. */
  readonly gitCalls: string[] = [];
  onGit?: (operation: "clone" | "push", sandboxId: string) => void | Promise<void>;
  run: (call: ExecCall) => SandboxExecResult | Promise<SandboxExecResult> = () => ({
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
  });

  readonly provider: SandboxProvider = (id, kind = "nimbus") => {
    this.kinds.set(id, kind);
    const files = (): Map<string, Uint8Array> => {
      let existing = this.files.get(id);
      if (existing === undefined) this.files.set(id, (existing = new Map()));
      return existing;
    };
    const port: SandboxPort = {
      id: `memory:${id}`,
      root: kind === "linux" ? "/workspace" : "/home/user",
      ...(kind === "linux"
        ? {
            git: {
              clone: async ({ repo, branch, dir }) => {
                this.gitCalls.push(`clone ${repo} ${branch} -> ${dir}`);
                files().set(`${dir}/.git/HEAD`, new TextEncoder().encode("ref"));
                await this.onGit?.("clone", id);
              },
              push: async ({ dir, branch }) => {
                this.gitCalls.push(`push ${branch} from ${dir}`);
                await this.onGit?.("push", id);
              },
            },
          }
        : {}),
      exec: async (command, options) => {
        const call = { sandboxId: id, command, ...options };
        this.calls.push(call);
        return this.run(call);
      },
      readBytes: async (path) => files().get(path) ?? null,
      write: async (path, content) => {
        files().set(
          path,
          typeof content === "string" ? new TextEncoder().encode(content) : content,
        );
      },
      stat: async (path) => {
        const bytes = files().get(path);
        if (bytes !== undefined) return { kind: "file", size: bytes.byteLength, mtimeMs: 1 };
        const isDirectory = [...files().keys()].some((file) => file.startsWith(`${path}/`));
        return isDirectory || path === "/home/user" || path === "/workspace"
          ? { kind: "directory", size: 0, mtimeMs: 1 }
          : null;
      },
      destroy: async () => {
        this.files.delete(id);
        this.destroyed.push(id);
      },
    };
    return port;
  };

  text(sandboxId: string, path: string): string | undefined {
    const bytes = this.files.get(sandboxId)?.get(path);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }
}
