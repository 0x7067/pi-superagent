/** The slice of a remote sandbox the agent's tools need. Nimbus implements it in production, a map in tests. */
export interface SandboxPort {
  /** Stable identity: equal ids see the same files. */
  readonly id: string;
  /** Directory relative paths resolve against. */
  readonly root: string;
  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>;
  /** `null` when the path does not exist. */
  readBytes(path: string): Promise<Uint8Array | null>;
  /** Creates missing parent directories. */
  write(path: string, content: string | Uint8Array): Promise<void>;
  /** `null` when the path does not exist. */
  stat(path: string): Promise<SandboxStat | null>;
  /**
   * The entries of a directory, one level deep and without following a symbolic link; `null` when the directory does
   * not exist. A sandbox without it cannot list its files.
   */
  list?(path: string): Promise<readonly SandboxEntry[] | null>;
  /** Releases the sandbox and its disk. Safe to call again. */
  destroy(reason: string): Promise<void>;
  /**
   * Ends every command, shell and server running in the sandbox and keeps its files: how many it ended. A server the
   * sandbox keeps running starts again as it would after a failure. A sandbox without it cannot be recovered.
   */
  recover?(): Promise<number>;
  /**
   * Git transport run outside the sandbox, for the harness's own clone and push. A sandbox without it is cloned into
   * and pushed from with commands that receive the credentials in their environment. A worker's own commands get
   * the agent's token separately, through its execution environment.
   */
  readonly git?: SandboxGit;
  /**
   * Commands that run on in the sandbox after the call that started them ends, as a session's restart ends it. A sandbox
   * without them runs every command attached to its caller.
   */
  readonly runs?: SandboxRuns;
  /**
   * Programs that serve on a port of the sandbox, which the host reaches over the sandbox's binding rather than the
   * internet. A sandbox without them serves nothing to the host.
   */
  readonly servers?: SandboxServers;
}

/** Servers on a sandbox's ports, reached by the host alone. */
export interface SandboxServers {
  /** Starts `command` as a server the sandbox keeps running: started again when it fails and after a reset. */
  start(command: string, options?: SandboxExecOptions): Promise<void>;
  /** The ports programs listen on now. */
  listening(): Promise<readonly number[]>;
  /** Stops the program listening on `port`; whether one was. */
  stop(port: number): Promise<boolean>;
  /** A request to the program listening on `port`, from the host. Its URL's path and query are the program's. */
  fetch(port: number, request: Request): Promise<Response>;
}

/**
 * Commands started under a key: a key runs its command once, however often it is started, and its result can be read
 * by whoever asks for it later, such as the same tool call run again after a restart.
 */
export interface SandboxRuns {
  /** Starts `command` under `key` unless something already started under it; `true` when this call started it. */
  start(key: string, command: string, options?: SandboxExecOptions): Promise<boolean>;
  /** What became of the command started under `key`. */
  result(key: string): Promise<SandboxRunState>;
}

export type SandboxRunState =
  /** Started and not finished. `startedAt` is when it was started, in milliseconds since the epoch. */
  | { readonly status: "running"; readonly startedAt: number }
  | { readonly status: "done"; readonly result: SandboxExecResult }
  /** It stopped without a result: the sandbox was reset or stopped it, as at its deadline. */
  | { readonly status: "lost"; readonly startedAt: number }
  /** Nothing was started under `key`. */
  | { readonly status: "unknown" };

export interface SandboxGit {
  /** Clones `owner/name` at `branch` into `dir`. A directory that already holds the clone is left as it is. */
  clone(options: { repo: string; branch: string; dir: string }): Promise<void>;
  /** Pushes `branch` of the clone in `dir` to its origin. Pushing a pushed branch changes nothing. */
  push(options: { dir: string; branch: string }): Promise<void>;
}

/** `nimbus`: WebAssembly on Workers, cheap and limited. `linux`: a container, any runtime. */
export type SandboxKind = "nimbus" | "linux";

export interface SandboxExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SandboxStat {
  readonly kind: "file" | "directory" | "symlink";
  readonly size: number;
  readonly mtimeMs: number;
}

/** One entry of a directory: its name and what `stat` would say of it. */
export interface SandboxEntry extends SandboxStat {
  readonly name: string;
}

/**
 * Whether a sandbox call failed because its Durable Object took new code in the middle of it, as on a deploy. Workerd
 * marks that error `durableObjectReset` (and leaves `retryable` unset); the object is back on the new code at once,
 * and the call may have run in part. Work written to run again can start over.
 */
export const isObjectReset = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { durableObjectReset?: unknown }).durableObjectReset === true;

/** Opens the sandbox with this id, creating it on first use. `kind` defaults to `nimbus`. */
export type SandboxProvider = (id: string, kind?: SandboxKind) => SandboxPort;
