import type { SandboxExecOptions, SandboxExecResult, SandboxStat } from "./port.ts";

/** Where the workspace is mounted in the container, and the root every relative path resolves against. */
export const LINUX_ROOT = "/workspace";
/** A container nobody has used for this long is stopped; its workspace files stay in the Durable Object. */
export const IDLE_STOP_MS = 10 * 60_000;
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;
/** Exit code of a command stopped at its deadline (`timeout(1)`'s convention), as the Nimbus sandbox reports it. */
const TIMEOUT_EXIT_CODE = 124;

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
      const result = await this.#workspace.exec(command, {
        cwd: options.cwd ?? LINUX_ROOT,
        ...(options.env === undefined ? {} : { env: { ...options.env } }),
        timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      });
      // The workspace reports a command it stopped at its deadline as cancelled, with the signal's exit code.
      const timedOut = result.status === "cancelled";
      return {
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : (result.exitCode ?? 1),
        stdout: result.stdout,
        stderr: timedOut
          ? `${result.stderr}command timed out after ${options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS}ms`
          : result.stderr,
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
    if (!result.ok) throw new Error(`git push failed: ${result.error ?? "rejected"}`);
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
