import type { Context } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  type ExecutionEnv,
  FileError,
  type BinaryReader,
  type DirReader,
  type FileInfo,
  type FileWatcher,
  type LineScan,
  LineScanner,
  ok,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import type { SandboxExecOptions, SandboxExecResult, SandboxPort } from "./port.ts";

/** Where temporary directories go on a sandbox: its own `/tmp`, which every sandbox image has. */
const TEMP_ROOT = "/tmp";
/** Exit code a sandbox reports for a command it stopped at its deadline (`timeout(1)`'s convention). */
const TIMEOUT_EXIT_CODE = 124;
/** How long a command started under a key may outlast its deadline before its wait gives up on it. */
const DEADLINE_GRACE_MS = 30_000;
/** First and longest pause between two reads of a running command's state. */
const FIRST_POLL_MS = 500;
const LONGEST_POLL_MS = 5_000;

/** Time for waiting on a command started under a key; tests give a clock of their own. */
export interface WaitClock {
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
};

const notSupported = <T>(operation: string, path?: string): Result<T, FileError> =>
  err(new FileError("not_supported", `${operation} is not supported in a remote sandbox`, path));

/** POSIX path resolution: `.` and `..` folded, no trailing slash. */
export function resolvePosixPath(cwd: string, path: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Quotes one word for `sh`. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * A pi-durable execution environment over a remote sandbox. It implements what the coding tools use (read, write,
 * edit, bash); the rest of the interface answers `not_supported`, so a tool that needs more fails with a clear error.
 */
export class SandboxExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #port: SandboxPort;
  /** Variables every command gets. Their values are secrets: output that repeats one has it masked. */
  readonly #env: Readonly<Record<string, string>>;
  readonly #clock: WaitClock;
  /** The tool call this environment runs commands for (`forCall`); without it, commands run attached. */
  readonly #callKey: string | undefined;
  /** Commands this environment started for its call, which number their keys in order. */
  #execs = 0;

  constructor(
    port: SandboxPort,
    cwd?: string,
    env: Readonly<Record<string, string>> = {},
    clock: WaitClock = realClock,
    callKey?: string,
  ) {
    this.#port = port;
    this.#env = env;
    this.#clock = clock;
    this.#callKey = callKey;
    this.id = port.id;
    this.cwd = cwd === undefined ? port.root : resolvePosixPath(port.root, cwd);
  }

  /**
   * This environment for one tool call, keyed by something the call keeps when it runs again after a restart: its
   * commands run on in the sandbox when the session stops, and the call run again waits for the same command instead
   * of starting it twice. A sandbox that cannot run commands that way runs them attached, as before.
   */
  forCall(key: string): SandboxExecutionEnv {
    return new SandboxExecutionEnv(this.#port, this.cwd, this.#env, this.#clock, key);
  }

  async #guard<T>(
    path: string,
    context: Context,
    run: (resolved: string) => Promise<Result<T, FileError>>,
  ): Promise<Result<T, FileError>> {
    const resolved = resolvePosixPath(this.cwd, path);
    if (context.abortSignal?.aborted === true) {
      return err(new FileError("aborted", "Aborted", resolved));
    }
    try {
      return await run(resolved);
    } catch (error) {
      return err(
        new FileError(
          "unknown",
          error instanceof Error ? error.message : String(error),
          resolved,
          error instanceof Error ? error : undefined,
        ),
      );
    }
  }

  async #file(resolved: string): Promise<Result<Uint8Array, FileError>> {
    const stat = await this.#port.stat(resolved);
    if (stat === null) return err(new FileError("not_found", "No such file", resolved));
    if (stat.kind === "directory") {
      return err(new FileError("is_directory", "Is a directory", resolved));
    }
    const bytes = await this.#port.readBytes(resolved);
    if (bytes === null) return err(new FileError("not_found", "No such file", resolved));
    return ok(bytes);
  }

  absolutePath(path: string): Promise<Result<string, FileError>> {
    return Promise.resolve(ok(resolvePosixPath(this.cwd, path)));
  }

  joinPath(parts: string[]): Promise<Result<string, FileError>> {
    const joined = parts.filter((part) => part !== "").join("/");
    return Promise.resolve(ok(joined.startsWith("/") ? resolvePosixPath("/", joined) : joined));
  }

  canonicalPath(path: string): Promise<Result<string, FileError>> {
    // Symlinks are not followed: equal resolved paths are the only identity the mutation queue needs.
    return Promise.resolve(ok(resolvePosixPath(this.cwd, path)));
  }

  exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    return this.#guard(path, context, async (resolved) =>
      ok((await this.#port.stat(resolved)) !== null),
    );
  }

  fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.#guard(path, context, async (resolved) => {
      const stat = await this.#port.stat(resolved);
      if (stat === null) return err(new FileError("not_found", "No such file", resolved));
      return ok({ name: baseName(resolved), path: resolved, ...stat });
    });
  }

  readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.#guard(path, context, (resolved) => this.#file(resolved));
  }

  readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#guard(path, context, async (resolved) => {
      const bytes = await this.#file(resolved);
      return bytes.ok ? ok(new TextDecoder().decode(bytes.value)) : bytes;
    });
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const lines = text.value.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return ok(options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines));
  }

  openBinaryReader(
    path: string,
    _options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    return this.#guard(path, context, async (resolved) => {
      // One fetch per open: a tool reads a file's info, a line scan and a byte range from the same snapshot.
      const bytes = await this.#file(resolved);
      if (!bytes.ok) return bytes;
      const stat = await this.#port.stat(resolved);
      const info: FileInfo = {
        name: baseName(resolved),
        path: resolved,
        kind: "file",
        size: bytes.value.byteLength,
        mtimeMs: stat?.mtimeMs ?? 0,
      };
      const reader: BinaryReader = {
        info: () => Promise.resolve(ok(info)),
        read: (offset, length) =>
          Promise.resolve(ok(bytes.value.subarray(offset, offset + length))),
        scanLines: (range) => {
          let scanner: LineScanner;
          try {
            scanner = new LineScanner(range.startLine, range.endLine);
          } catch {
            return Promise.resolve(
              err<LineScan, FileError>(new FileError("invalid", "Invalid line range", resolved)),
            );
          }
          scanner.push(bytes.value);
          return Promise.resolve(ok(scanner.finish()));
        },
        close: () => Promise.resolve(),
      };
      return ok(reader);
    });
  }

  writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.#guard(path, context, async (resolved) => {
      await this.#port.write(resolved, content);
      return ok(undefined);
    });
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted === true) return err(new ExecutionError("aborted", "Aborted"));
    const line = typeof command === "string" ? command : command.map(shellQuote).join(" ");
    const signal = context.abortSignal;
    const aborted = Promise.withResolvers<"aborted">();
    const onAbort = (): void => aborted.resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const execOptions: SandboxExecOptions = {
        cwd: options?.cwd === undefined ? this.cwd : resolvePosixPath(this.cwd, options.cwd),
        ...(options?.env === undefined && Object.keys(this.#env).length === 0
          ? {}
          : { env: { ...this.#env, ...options?.env } }),
        // pi-durable counts the timeout in seconds.
        ...(options?.timeout === undefined ? {} : { timeoutMs: options.timeout * 1000 }),
      };
      const runs = this.#port.runs;
      // An abort returns at once. The sandbox has no cancel for a plain command: it runs to its own deadline, or
      // until whoever aborted destroys the sandbox.
      const result =
        this.#callKey === undefined || runs === undefined
          ? await Promise.race([this.#port.exec(line, execOptions), aborted.promise])
          : await Promise.race([
              this.#run(runs, `${this.#callKey}-${this.#execs++}`, line, execOptions, signal),
              aborted.promise,
            ]);
      if (result === "aborted") return err(new ExecutionError("aborted", "Aborted"));
      // The sandbox returns whole output, so it reaches the tool once per stream instead of as it is written.
      const mask = (output: string): string =>
        Object.values(this.#env).reduce(
          (text, secret) => (secret === "" ? text : text.replaceAll(secret, "***")),
          output,
        );
      if (result.stdout !== "") {
        options?.onOutput?.(mask(result.stdout), context, { stream: "stdout" });
      }
      if (result.stderr !== "") {
        options?.onOutput?.(mask(result.stderr), context, { stream: "stderr" });
      }
      if (options?.timeout !== undefined && result.exitCode === TIMEOUT_EXIT_CODE) {
        return err(
          new ExecutionError("timeout", `Command timed out after ${options.timeout} seconds`),
        );
      }
      return ok({ exitCode: result.exitCode });
    } catch (error) {
      return err(
        new ExecutionError(
          "unknown",
          error instanceof Error ? error.message : String(error),
          error instanceof Error ? error : undefined,
        ),
      );
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Starts `line` under `key` unless it already started, and waits for its result. A command that stopped without one
   * after its deadline timed out; before it, its sandbox lost it.
   */
  async #run(
    runs: NonNullable<SandboxPort["runs"]>,
    key: string,
    line: string,
    options: SandboxExecOptions,
    signal: AbortSignal | undefined,
  ): Promise<SandboxExecResult | "aborted"> {
    await runs.start(key, line, options);
    const timedOut: SandboxExecResult = {
      exitCode: TIMEOUT_EXIT_CODE,
      stdout: "",
      stderr: `command timed out after ${options.timeoutMs}ms`,
    };
    for (let pause = FIRST_POLL_MS; ; pause = Math.min(pause * 2, LONGEST_POLL_MS)) {
      if (signal?.aborted === true) return "aborted";
      const state = await runs.result(key);
      if (state.status === "done") return state.result;
      if (state.status === "unknown") throw new Error(`No command was started under ${key}`);
      const elapsed = this.#clock.now() - state.startedAt;
      const deadline = options.timeoutMs;
      if (state.status === "lost") {
        if (deadline !== undefined && elapsed >= deadline) return timedOut;
        throw new Error(
          "The command stopped without an exit status: its sandbox was reset or stopped it",
        );
      }
      if (deadline !== undefined && elapsed >= deadline + DEADLINE_GRACE_MS) return timedOut;
      await this.#clock.sleep(pause, signal);
    }
  }

  cleanup(): Promise<void> {
    return Promise.resolve();
  }

  openTextLineReader(path: string): Promise<Result<TextLineReader, FileError>> {
    return Promise.resolve(notSupported("openTextLineReader", path));
  }
  appendFile(path: string): Promise<Result<void, FileError>> {
    return Promise.resolve(notSupported("appendFile", path));
  }
  truncateFile(path: string): Promise<Result<void, FileError>> {
    return Promise.resolve(notSupported("truncateFile", path));
  }
  flushFile(): Promise<Result<void, FileError>> {
    // Sandbox writes are durable when they return.
    return Promise.resolve(ok(undefined));
  }
  renameFile(sourcePath: string): Promise<Result<void, FileError>> {
    return Promise.resolve(notSupported("renameFile", sourcePath));
  }
  listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const list = this.#port.list?.bind(this.#port);
    if (list === undefined) return Promise.resolve(notSupported("listDir", path));
    return this.#guard(path, context, async (resolved) => {
      const entries = await list(resolved);
      if (entries === null) return err(new FileError("not_found", "No such directory", resolved));
      return ok(
        entries.map(({ name, kind, size, mtimeMs }) => ({
          name,
          path: resolved === "/" ? `/${name}` : `${resolved}/${name}`,
          kind,
          size,
          mtimeMs,
        })),
      );
    });
  }
  openDirReader(path: string): Promise<Result<DirReader, FileError>> {
    return Promise.resolve(notSupported("openDirReader", path));
  }
  watch(): Promise<Result<FileWatcher, FileError>> {
    return Promise.resolve(notSupported("watch"));
  }
  createDir(path: string): Promise<Result<void, FileError>> {
    return Promise.resolve(notSupported("createDir", path));
  }
  remove(path: string): Promise<Result<void, FileError>> {
    return Promise.resolve(notSupported("remove", path));
  }
  /**
   * A new directory under the sandbox's `/tmp`, for its owner alone: code mode saves the images a script shows there
   * (pi-durable codemode `outputDir`). The name is new each time, so no two callers share one.
   */
  async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const path = `${TEMP_ROOT}/${prefix ?? "tmp-"}${crypto.randomUUID()}`;
    if (context.abortSignal?.aborted === true)
      return err(new FileError("aborted", "Aborted", path));
    try {
      const made = await this.#port.exec(`mkdir -p -m 700 ${shellQuote(path)}`, {
        cwd: this.#port.root,
      });
      if (made.exitCode !== 0)
        return err(
          new FileError(
            "unknown",
            `Could not make a temporary directory: ${made.stderr.trim() || `exit ${made.exitCode}`}`,
            path,
          ),
        );
      return ok(path);
    } catch (error) {
      return err(
        new FileError("unknown", error instanceof Error ? error.message : String(error), path),
      );
    }
  }
  /** A new empty file in a new temporary directory, named with the prefix and suffix given. */
  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const directory = await this.createTempDir(undefined, context);
    if (!directory.ok) return directory;
    const path = `${directory.value}/${options?.prefix ?? ""}${crypto.randomUUID()}${options?.suffix ?? ""}`;
    const written = await this.writeFile(path, "", context);
    return written.ok ? ok(path) : written;
  }
}
