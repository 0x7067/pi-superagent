import type { SandboxExecOptions, SandboxPort, SandboxRunState, SandboxRuns } from "./port.ts";

/** How a sandbox starts a process that outlives the call starting it, and tells whether it still runs. */
export interface DetachedProcesses {
  /** Starts `command` and returns at once, with a handle naming the process for `running`. */
  start(command: string, options: SandboxExecOptions): Promise<string>;
  running(handle: string): Promise<boolean>;
  /** Publishes files written asynchronously by a detached process, for a replicated workspace view. */
  refresh?(): Promise<void>;
  /** Interpreter for command files (Linux uses Bash; Nimbus provides sh). */
  shell?: string;
}

/** Where the runs live in the sandbox, out of the way of the work under its root. */
const RUNS_DIR = ".pi-runs";

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;
const decode = (bytes: Uint8Array | null): string =>
  bytes === null ? "" : new TextDecoder().decode(bytes);

/**
 * Runs kept in the sandbox's own files, so they outlive the caller: each key has a directory holding the command, the
 * runner that runs it once, and what it wrote and how it exited. The runner takes a lock first, so a second start of
 * the same key, as after a restart that came between starting it and recording the start, runs nothing.
 */
export function fileRuns(
  port: Pick<SandboxPort, "root" | "write" | "readBytes" | "stat">,
  processes: DetachedProcesses,
  now: () => number = Date.now,
): SandboxRuns {
  const dir = (key: string): string => `${port.root}/${RUNS_DIR}/${key.replace(/[^\w.-]/g, "_")}`;
  const read = async (path: string): Promise<string | undefined> => {
    const bytes = await port.readBytes(path);
    return bytes === null ? undefined : decode(bytes);
  };

  return {
    async start(key, command, options = {}) {
      const at = dir(key);
      // Recorded once its process started; until then a start may not have reached the sandbox, and runs again.
      if ((await port.stat(`${at}/pid`)) !== null) return false;
      const started = (await port.stat(`${at}/started`)) !== null;
      if (started && processes.refresh !== undefined) {
        await processes.refresh();
        if ((await port.stat(`${at}/pid`)) !== null) return false;
      }
      await port.write(`${at}/cmd`, command);
      await port.write(
        `${at}/run`,
        [
          `d=${quote(at)}`,
          `mkdir "$d/lock" 2>/dev/null || exit 0`,
          `echo $$ > "$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid" || exit 1`,
          `${processes.shell ?? "sh"} "$d/cmd" > "$d/out" 2> "$d/err"`,
          `echo $? > "$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"`,
          "",
        ].join("\n"),
      );
      if (!started) {
        await port.write(`${at}/started`, String(now()));
      }
      await port.write(`${at}/launching`, String(now()));
      await processes.start(`sh ${quote(`${at}/run`)}`, options);
      return true;
    },

    async result(key): Promise<SandboxRunState> {
      const at = dir(key);
      const done = async (): Promise<SandboxRunState | undefined> => {
        const exit = await read(`${at}/exit`);
        if (exit === undefined) return undefined;
        const [stdout, stderr] = await Promise.all([read(`${at}/out`), read(`${at}/err`)]);
        return {
          status: "done",
          result: { exitCode: Number(exit.trim()), stdout: stdout ?? "", stderr: stderr ?? "" },
        };
      };
      const finished = await done();
      if (finished !== undefined) return finished;
      const started = await read(`${at}/started`);
      if (started === undefined) return { status: "unknown" };
      const startedAt = Number(started);
      let handle = await read(`${at}/pid`);
      // The launcher's last sync may precede the detached process writing its own PID and result.
      if (handle === undefined && processes.refresh !== undefined) {
        await processes.refresh();
        const result = await done();
        if (result !== undefined) return result;
        handle = await read(`${at}/pid`);
      }
      const launchingAt = Number(await read(`${at}/launching`));
      // Startup grace belongs to this attempt; the original command deadline stays unchanged.
      if (
        (handle === undefined && now() - launchingAt < 30_000) ||
        (handle !== undefined && (await processes.running(handle.trim())))
      ) {
        return { status: "running", startedAt };
      }
      // It may have finished between the two reads.
      return (await done()) ?? { status: "lost", startedAt };
    },
  };
}
