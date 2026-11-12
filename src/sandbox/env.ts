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
import type { SandboxPort } from "./port.ts";

/** Exit code a sandbox reports for a command it stopped at its deadline (`timeout(1)`'s convention). */
const TIMEOUT_EXIT_CODE = 124;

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

  constructor(port: SandboxPort, cwd?: string, env: Readonly<Record<string, string>> = {}) {
    this.#port = port;
    this.#env = env;
    this.id = port.id;
    this.cwd = cwd === undefined ? port.root : resolvePosixPath(port.root, cwd);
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
      // An abort returns at once. The sandbox has no cancel for a plain command: it runs to its own deadline, or
      // until whoever aborted destroys the sandbox.
      const result = await Promise.race([
        this.#port.exec(line, {
          cwd: options?.cwd === undefined ? this.cwd : resolvePosixPath(this.cwd, options.cwd),
          ...(options?.env === undefined && Object.keys(this.#env).length === 0
            ? {}
            : { env: { ...this.#env, ...options?.env } }),
          // pi-durable counts the timeout in seconds.
          ...(options?.timeout === undefined ? {} : { timeoutMs: options.timeout * 1000 }),
        }),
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
  listDir(path: string): Promise<Result<FileInfo[], FileError>> {
    return Promise.resolve(notSupported("listDir", path));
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
  createTempDir(): Promise<Result<string, FileError>> {
    return Promise.resolve(notSupported("createTempDir"));
  }
  createTempFile(): Promise<Result<string, FileError>> {
    return Promise.resolve(notSupported("createTempFile"));
  }
}
