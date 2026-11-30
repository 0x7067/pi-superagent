import type {
  SandboxExecOptions,
  SandboxExecResult,
  SandboxPort,
  SandboxProvider,
  SandboxRunState,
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
  /** Sandboxes recovered (`SandboxPort.recover`), in order. */
  readonly recovered: string[] = [];
  /** Called as a recovery starts: a test holds one here to see what a second one meanwhile does. */
  onRecover?: (sandboxId: string) => void | Promise<void>;
  /** Commands started under a key (`SandboxPort.runs`), each also among `calls`. */
  readonly starts: (ExecCall & { readonly key: string })[] = [];
  /** What became of each keyed command, by sandbox id and key; a pending `run` keeps it running. */
  readonly #runs = new Map<string, { result?: SandboxExecResult; failed?: true }>();
  /**
   * Called before a write lands: a test holds a writer here so its write lands after another's, and a rejection is a
   * write that failed and left the file as it was.
   */
  onWrite?: (sandboxId: string, path: string, content: string) => void | Promise<void>;
  /** Directories made (`SandboxPort.mkdir`), with their mode, by sandbox id and path. */
  readonly directories = new Map<string, Map<string, number>>();
  /** Called before a directory is made: a rejection is a mkdir that failed. */
  onMkdir?: (sandboxId: string, path: string) => void | Promise<void>;
  /** Servers listening on each sandbox's ports (`SandboxPort.servers`), by sandbox id and port. */
  readonly listening = new Map<string, Map<number, (request: Request) => Promise<Response>>>();
  /** Commands started as servers, each also among `calls`. */
  readonly servers: ExecCall[] = [];
  readonly #reservations = new Map<string, Map<number, string>>();
  readonly #listenerOwners = new Map<string, Map<number, string>>();
  /**
   * What a command started as a server serves: the port it listens on and how it answers. `read` reads the sandbox's
   * files. None by default: the command listens on no port.
   */
  serve: (
    call: ExecCall,
    read: (path: string) => string | undefined,
  ) => { port: number; fetch: (request: Request) => Promise<Response> } | undefined = () =>
    undefined;
  run: (call: ExecCall) => SandboxExecResult | Promise<SandboxExecResult> = () => ({
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
  });

  readonly provider: SandboxProvider = (id) => {
    const files = (): Map<string, Uint8Array> => {
      let existing = this.files.get(id);
      if (existing === undefined) this.files.set(id, (existing = new Map()));
      return existing;
    };
    const port: SandboxPort = {
      id: `memory:${id}`,
      root: "/home/user",
      exec: async (command, options) => {
        const call = { sandboxId: id, command, ...options };
        this.calls.push(call);
        return this.run(call);
      },
      runs: {
        start: async (key, command, options) => {
          if (this.#runs.has(`${id}/${key}`)) return false;
          const call = { sandboxId: id, command, ...options };
          this.calls.push(call);
          this.starts.push({ ...call, key });
          const run: { result?: SandboxExecResult; failed?: true } = {};
          this.#runs.set(`${id}/${key}`, run);
          const outcome = this.run(call);
          if (outcome instanceof Promise) {
            // A command a recovery ended keeps no result its process would still have given.
            outcome.then(
              (result) => {
                if (run.failed !== true) run.result = result;
              },
              () => (run.failed = true),
            );
          } else {
            run.result = outcome;
          }
          return true;
        },
        result: async (key): Promise<SandboxRunState> => {
          const run = this.#runs.get(`${id}/${key}`);
          if (run === undefined) return { status: "unknown" };
          if (run.result !== undefined) return { status: "done", result: run.result };
          return { status: run.failed === true ? "lost" : "running", startedAt: 0 };
        },
      },
      servers: {
        reserve: async (owner, port) => {
          let held = this.#reservations.get(id);
          if (held === undefined) this.#reservations.set(id, (held = new Map()));
          if (held.get(port) === owner) return true;
          if (held.has(port) || this.listening.get(id)?.has(port)) return false;
          held.set(port, owner);
          return true;
        },
        release: async (owner) => {
          const held = this.#reservations.get(id);
          for (const [port, current] of held ?? []) {
            if (current !== owner) continue;
            held!.delete(port);
            const listeners = this.#listenerOwners.get(id);
            if (listeners?.get(port) === owner) {
              listeners.delete(port);
              this.listening.get(id)?.delete(port);
            }
            return true;
          }
          return false;
        },
        start: async (command, owner) => {
          const call = { sandboxId: id, command };
          this.calls.push(call);
          this.servers.push(call);
          const server = this.serve(call, (path) => this.text(id, path));
          if (server === undefined) return;
          let ports = this.listening.get(id);
          if (ports === undefined) this.listening.set(id, (ports = new Map()));
          ports.set(server.port, server.fetch);
          let listeners = this.#listenerOwners.get(id);
          if (listeners === undefined) this.#listenerOwners.set(id, (listeners = new Map()));
          listeners.set(server.port, owner);
        },
        listening: async (owner) =>
          [...(this.listening.get(id)?.keys() ?? [])].filter(
            (port) => owner === undefined || this.#listenerOwners.get(id)?.get(port) === owner,
          ),
        stop: async (listened) => {
          this.#listenerOwners.get(id)?.delete(listened);
          return this.listening.get(id)?.delete(listened) ?? false;
        },
        fetch: async (listened, request) =>
          (await this.listening.get(id)?.get(listened)?.(request)) ??
          new Response("nothing listens on this port", { status: 502 }),
      },
      readBytes: async (path) => files().get(path) ?? null,
      write: async (path, content) => {
        const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
        await this.onWrite?.(id, path, new TextDecoder().decode(bytes));
        files().set(path, bytes);
      },
      mkdir: async (path, mode) => {
        await this.onMkdir?.(id, path);
        let made = this.directories.get(id);
        if (made === undefined) this.directories.set(id, (made = new Map()));
        made.set(path, mode);
      },
      stat: async (path) => {
        if (this.directories.get(id)?.has(path) === true)
          return { kind: "directory", size: 0, mtimeMs: 1 };
        const bytes = files().get(path);
        if (bytes !== undefined) return { kind: "file", size: bytes.byteLength, mtimeMs: 1 };
        // A parent of a file, or of a directory `mkdir` made, is a directory too.
        const isDirectory = [...files().keys(), ...(this.directories.get(id)?.keys() ?? [])].some(
          (file) => file.startsWith(`${path}/`),
        );
        return isDirectory || path === "/home/user" || path === "/workspace"
          ? { kind: "directory", size: 0, mtimeMs: 1 }
          : null;
      },
      list: async (path) => {
        const prefix = `${path}/`;
        const names = new Map<string, "file" | "directory">();
        // Made directories are entries too, empty ones and the parents `mkdir` made with them.
        for (const file of [...files().keys(), ...(this.directories.get(id)?.keys() ?? [])]) {
          if (!file.startsWith(prefix)) continue;
          const rest = file.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash === -1)
            names.set(
              rest,
              this.directories.get(id)?.has(file) === true
                ? "directory"
                : (names.get(rest) ?? "file"),
            );
          else names.set(rest.slice(0, slash), "directory");
        }
        // A directory exists here while it was made or a file is under it; the root always does.
        if (
          names.size === 0 &&
          this.directories.get(id)?.has(path) !== true &&
          path !== "/home/user" &&
          path !== "/workspace"
        )
          return null;
        return [...names].map(([name, kind]) => ({
          name,
          kind,
          size: kind === "file" ? (files().get(`${prefix}${name}`)?.byteLength ?? 0) : 0,
          mtimeMs: 1,
        }));
      },
      destroy: async () => {
        // Its files, its commands and its servers all go: nothing was started on the new one.
        this.files.delete(id);
        this.directories.delete(id);
        this.listening.delete(id);
        this.#reservations.delete(id);
        this.#listenerOwners.delete(id);
        for (const [key, run] of this.#runs)
          if (key.startsWith(`${id}/`)) {
            run.failed = true;
            this.#runs.delete(key);
          }
        this.destroyed.push(id);
      },
      // Every command still running ends without a result, as a killed process does; files and servers stay.
      recover: async () => {
        await this.onRecover?.(id);
        let ended = 0;
        for (const [key, run] of this.#runs)
          if (key.startsWith(`${id}/`) && run.result === undefined && run.failed !== true) {
            run.failed = true;
            ended++;
          }
        this.recovered.push(id);
        return ended;
      },
    };
    return port;
  };

  text(sandboxId: string, path: string): string | undefined {
    const bytes = this.files.get(sandboxId)?.get(path);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }
}
