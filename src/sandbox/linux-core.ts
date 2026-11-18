import type { SandboxExecOptions, SandboxExecResult, SandboxStat } from "./port.ts";

/** Where the workspace is mounted in the container, and the root every relative path resolves against. */
export const LINUX_ROOT = "/workspace";
/** A container nobody has used for this long is stopped; its workspace files stay in the Durable Object. */
export const IDLE_STOP_MS = 10 * 60_000;
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;
/** Exit code of a command stopped at its deadline (`timeout(1)`'s convention), as the Nimbus sandbox reports it. */
const TIMEOUT_EXIT_CODE = 124;
/** A process a signal ended, as the shell reports it: 128 plus the signal's number. */
const SIGNALS: Readonly<Record<number, string>> = {
  129: "SIGHUP",
  130: "SIGINT",
  137: "SIGKILL",
  143: "SIGTERM",
};

/** The parts of a `@cloudflare/computer` workspace the sandbox uses. */
export interface LinuxWorkspace {
  exec(
    command: string,
    options: { cwd: string; env?: Record<string, string>; timeoutMs: number },
  ): Promise<{
    status: "completed" | "failed" | "cancelled";
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Without following a symlink. */
  lstat(path: string): Promise<{
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
    size: number;
    mtime: number;
  }>;
  clone(options: { url: string; dir: string; ref: string }): Promise<void>;
  push(options: { dir: string; ref: string }): Promise<{ ok: boolean; error: string | null }>;
}

/** What the sandbox needs from its Durable Object besides the workspace. */
export interface LinuxHost {
  now(): number;
  /** Wakes the object at `at` to check whether the container is idle. */
  setAlarm(at: number): Promise<void>;
  containerRunning(): boolean;
  stopContainer(reason: string): Promise<void>;
  /** Deletes the workspace's files and every other stored value. */
  deleteStorage(): Promise<void>;
}

const isMissing = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

/**
 * One Linux sandbox: commands in a container, files in a workspace that outlives it. Stops the container when idle,
 * so a work item waiting days for a reply costs nothing; the next command starts a fresh container on the same files.
 */
export class LinuxSandboxCore {
  readonly #workspace: LinuxWorkspace;
  readonly #host: LinuxHost;
  #running = 0;
  #lastUsed = 0;

  constructor(workspace: LinuxWorkspace, host: LinuxHost) {
    this.#workspace = workspace;
    this.#host = host;
  }

  /** Runs `work` as use of the container: it is not stopped meanwhile, and its idle clock restarts afterwards. */
  async #use<T>(work: () => Promise<T>): Promise<T> {
    this.#running++;
    try {
      return await work();
    } finally {
      this.#running--;
      this.#lastUsed = this.#host.now();
      await this.#host.setAlarm(this.#lastUsed + IDLE_STOP_MS);
    }
  }

  exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return this.#use(async () => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
      const startedAt = this.#host.now();
      const result = await this.#workspace.exec(command, {
        cwd: options.cwd ?? LINUX_ROOT,
        ...(options.env === undefined ? {} : { env: { ...options.env } }),
        timeoutMs,
      });
      if (result.status !== "cancelled") {
        return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
      }
      // The workspace reports a command its deadline stopped the same way as one a signal ended early: cancelled,
      // with the signal's exit code. Only a run whose elapsed time reached its budget is called a timeout; a signal
      // that ended one before keeps its own exit code, so a command such as `pkill -f …` that kills its own shell is
      // not read as a timeout. `@cloudflare/computer` exposes no deadline evidence of its own and no command-local
      // timing, so this elapsed time — the whole call, including the container's start, queueing and the transport of
      // the result — is the only discriminator, and it is a heuristic, not a fact: a signal that ends a command early
      // can still be reported as a timeout when its result arrives more than `timeoutMs` minus the command's true
      // runtime later (a synthetic probe made a SIGTERM exit 143 read as 124 at twice the budget's observed elapsed).
      // A command the deadline really stopped is always reported as a timeout; a cancellation below the budget is
      // named by its exit code, which is right whenever the result was not delayed that far.
      const elapsed = this.#host.now() - startedAt;
      if (elapsed < timeoutMs) {
        const exitCode = result.exitCode ?? 1;
        const signal = SIGNALS[exitCode];
        return {
          exitCode,
          stdout: result.stdout,
          stderr: `${result.stderr}command was ${signal === undefined ? `ended early with exit code ${exitCode}` : `terminated by ${signal} (exit ${exitCode})`} after ${elapsed}ms, before its ${timeoutMs}ms deadline`,
        };
      }
      return {
        exitCode: TIMEOUT_EXIT_CODE,
        stdout: result.stdout,
        stderr: `${result.stderr}command timed out after ${timeoutMs}ms`,
      };
    });
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    try {
      return await this.#workspace.readFile(path);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async write(path: string, content: string | Uint8Array): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf("/"));
    if (parent !== "") await this.#workspace.mkdir(parent);
    await this.#workspace.writeFile(path, content);
  }

  async stat(path: string): Promise<SandboxStat | null> {
    try {
      const stat = await this.#workspace.lstat(path);
      const kind = stat.isDirectory ? "directory" : stat.isSymbolicLink ? "symlink" : "file";
      return { kind, size: stat.size, mtimeMs: stat.mtime };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async clone(options: { repo: string; branch: string; dir: string }): Promise<void> {
    if ((await this.stat(`${options.dir}/.git`)) !== null) return;
    const parent = options.dir.slice(0, options.dir.lastIndexOf("/"));
    if (parent !== "") await this.#workspace.mkdir(parent);
    await this.#workspace.clone({
      url: `https://github.com/${options.repo}.git`,
      dir: options.dir,
      ref: options.branch,
    });
  }

  async push(options: { dir: string; branch: string }): Promise<void> {
    const result = await this.#workspace.push({ dir: options.dir, ref: options.branch });
    if (!result.ok)
      throw new Error(
        `the harness's push of branch ${options.branch} failed: ${result.error ?? "rejected"}`,
      );
  }

  /** The idle check: stops the container once nothing has used it for `IDLE_STOP_MS`. */
  async alarm(): Promise<void> {
    if (!this.#host.containerRunning()) return;
    const idleSince = this.#lastUsed;
    if (this.#running > 0 || this.#host.now() - idleSince < IDLE_STOP_MS) {
      // In use, or used since this alarm was set (an evicted object forgets when: count from now).
      await this.#host.setAlarm(this.#host.now() + IDLE_STOP_MS);
      return;
    }
    await this.#host.stopContainer("idle");
  }

  async destroy(reason: string): Promise<void> {
    if (this.#host.containerRunning()) await this.#host.stopContainer(reason);
    await this.#host.deleteStorage();
  }
}
