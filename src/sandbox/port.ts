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
  /** Releases the sandbox and its disk. Safe to call again. */
  destroy(reason: string): Promise<void>;
  /**
   * Git transport run outside the sandbox, for the harness's own clone and push. A sandbox without it is cloned into
   * and pushed from with commands that receive the credentials in their environment. A worker's own commands get
   * the agent's token separately, through its execution environment.
   */
  readonly git?: SandboxGit;
}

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
