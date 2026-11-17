import { describe, expect, it } from "vitest";
import {
  IDLE_STOP_MS,
  type LinuxHost,
  LinuxSandboxCore,
  type LinuxWorkspace,
} from "../src/sandbox/linux-core.ts";

const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });

/** A workspace held in memory, and a host whose clock and container the test controls. */
function world() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/workspace"]);
  const calls: string[] = [];
  const state = {
    now: 1_000_000,
    alarm: undefined as number | undefined,
    running: false,
    stopped: [] as string[],
    storageDeleted: false,
    exec: (async () => ({
      status: "completed",
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    })) as LinuxWorkspace["exec"],
    pushResult: { ok: true, error: null } as { ok: boolean; error: string | null },
  };
  const workspace: LinuxWorkspace = {
    exec: async (command, options) => {
      state.running = true;
      calls.push(
        `exec ${command} cwd=${options.cwd} timeout=${options.timeoutMs} env=${JSON.stringify(options.env ?? {})}`,
      );
      return state.exec(command, options);
    },
    readFile: async (path) => {
      const bytes = files.get(path);
      if (bytes === undefined) throw missing(path);
      return bytes;
    },
    writeFile: async (path, content) => {
      if (!dirs.has(path.slice(0, path.lastIndexOf("/")))) throw missing(path);
      files.set(path, typeof content === "string" ? new TextEncoder().encode(content) : content);
    },
    mkdir: async (path) => {
      let prefix = "";
      for (const part of path.split("/").filter(Boolean)) dirs.add((prefix += `/${part}`));
    },
    lstat: async (path) => {
      const bytes = files.get(path);
      if (bytes !== undefined) {
        return {
          isFile: true,
          isDirectory: false,
          isSymbolicLink: false,
          size: bytes.byteLength,
          mtime: 7,
        };
      }
      if (dirs.has(path))
        return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0, mtime: 7 };
      throw missing(path);
    },
    clone: async ({ url, dir, ref }) => {
      calls.push(`clone ${url} ${ref} -> ${dir}`);
      dirs.add(dir);
      dirs.add(`${dir}/.git`);
    },
    push: async ({ dir, ref }) => {
      calls.push(`push ${ref} from ${dir}`);
      return state.pushResult;
    },
  };
  const host: LinuxHost = {
    now: () => state.now,
    setAlarm: async (at) => {
      state.alarm = at;
    },
    containerRunning: () => state.running,
    stopContainer: async (reason) => {
      state.running = false;
      state.stopped.push(reason);
    },
    deleteStorage: async () => {
      state.storageDeleted = true;
    },
  };
  return { sandbox: new LinuxSandboxCore(workspace, host), state, calls, files };
}

describe("Linux sandbox", () => {
  it("runs a command in the workspace root by default and returns its output", async () => {
    const { sandbox, calls } = world();
    expect(await sandbox.exec("npm test")).toEqual({ exitCode: 0, stdout: "ok\n", stderr: "" });
    expect(
      await sandbox.exec("go test ./...", {
        cwd: "/workspace/repo",
        env: { CI: "true" },
        timeoutMs: 5000,
      }),
    ).toEqual({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    });
    expect(calls).toEqual([
      "exec npm test cwd=/workspace timeout=600000 env={}",
      'exec go test ./... cwd=/workspace/repo timeout=5000 env={"CI":"true"}',
    ]);
  });

  it("reports a command stopped at its deadline with the timeout exit code", async () => {
    const { sandbox, state } = world();
    state.exec = async () => {
      // The deadline stops the command: the whole budget passes before the call returns.
      state.now += 1000;
      return {
        status: "cancelled",
        exitCode: 143,
        stdout: "partial\n",
        stderr: "",
      };
    };
    expect(await sandbox.exec("sleep 60", { timeoutMs: 1000 })).toEqual({
      exitCode: 124,
      stdout: "partial\n",
      stderr: "command timed out after 1000ms",
    });
  });

  it("reports a command a signal ended early with its own exit code, not as a timeout", async () => {
    const { sandbox, state } = world();
    state.exec = async () => {
      // As a `pkill -f` that matches its own shell: the command dies in seconds, well inside its budget.
      state.now += 2_750;
      return { status: "cancelled", exitCode: 143, stdout: "", stderr: "" };
    };
    expect(await sandbox.exec('pkill -f "server/fixture.ts"', { timeoutMs: 1_800_000 })).toEqual({
      exitCode: 143,
      stdout: "",
      stderr:
        "command was terminated by SIGTERM (exit 143) after 2750ms, before its 1800000ms deadline",
    });
  });

  it("names an exit code that ends a command early without a signal", async () => {
    const { sandbox, state } = world();
    state.exec = async () => {
      state.now += 100;
      return { status: "cancelled", exitCode: null, stdout: "", stderr: "" };
    };
    expect(await sandbox.exec("bash -c 'kill -9 $$'", { timeoutMs: 60_000 })).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "command was ended early with exit code 1 after 100ms, before its 60000ms deadline",
    });
  });

  it("passes a failing command's exit code through", async () => {
    const { sandbox, state } = world();
    state.exec = async () => ({ status: "failed", exitCode: 2, stdout: "", stderr: "boom\n" });
    expect(await sandbox.exec("false")).toEqual({ exitCode: 2, stdout: "", stderr: "boom\n" });
  });

  it("writes a file with its missing parent directories and reads it back", async () => {
    const { sandbox } = world();
    await sandbox.write("/workspace/repo/src/a.txt", "hello");

    expect(new TextDecoder().decode((await sandbox.readBytes("/workspace/repo/src/a.txt"))!)).toBe(
      "hello",
    );
    expect(await sandbox.stat("/workspace/repo/src/a.txt")).toEqual({
      kind: "file",
      size: 5,
      mtimeMs: 7,
    });
    expect(await sandbox.stat("/workspace/repo/src")).toEqual({
      kind: "directory",
      size: 0,
      mtimeMs: 7,
    });
  });

  it("answers null for a path that does not exist", async () => {
    const { sandbox } = world();
    expect(await sandbox.readBytes("/workspace/nope.txt")).toBeNull();
    expect(await sandbox.stat("/workspace/nope.txt")).toBeNull();
  });

  it("clones the repository branch once, however often it is asked", async () => {
    const { sandbox, calls } = world();
    const options = { repo: "acme/widgets", branch: "main", dir: "/workspace/repo" };
    await sandbox.clone(options);
    await sandbox.clone(options);
    expect(calls).toEqual(["clone https://github.com/acme/widgets.git main -> /workspace/repo"]);
  });

  it("fails a rejected push with the remote's reason", async () => {
    const { sandbox, state } = world();
    await sandbox.push({ dir: "/workspace/repo", branch: "superagent/7" });
    state.pushResult = { ok: false, error: "non-fast-forward" };
    await expect(sandbox.push({ dir: "/workspace/repo", branch: "superagent/7" })).rejects.toThrow(
      "the harness's push of branch superagent/7 failed: non-fast-forward",
    );
  });

  it("stops the container after ten idle minutes and keeps the files", async () => {
    const { sandbox, state, files } = world();
    await sandbox.write("/workspace/a.txt", "kept");
    await sandbox.exec("npm test");
    expect(state.alarm).toBe(state.now + IDLE_STOP_MS);

    // Woken early: still inside the idle window.
    state.now += IDLE_STOP_MS - 1;
    await sandbox.alarm();
    expect(state.stopped).toEqual([]);

    state.now += 1;
    await sandbox.alarm();
    expect(state.stopped).toEqual(["idle"]);
    expect(files.has("/workspace/a.txt")).toBe(true);
    expect(state.storageDeleted).toBe(false);
  });

  it("leaves the container running while a command is in flight, and checks again later", async () => {
    const { sandbox, state } = world();
    const release = Promise.withResolvers<void>();
    state.exec = async () => {
      await release.promise;
      return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
    };
    const running = sandbox.exec("npm run build");
    await Promise.resolve();
    state.now += IDLE_STOP_MS * 3;

    await sandbox.alarm();
    expect(state.stopped).toEqual([]);
    expect(state.alarm).toBe(state.now + IDLE_STOP_MS);

    release.resolve();
    await running;
  });

  it("destroys the container and its files, and can be destroyed again", async () => {
    const { sandbox, state } = world();
    await sandbox.exec("true");
    await sandbox.destroy("issue closed");
    expect(state.stopped).toEqual(["issue closed"]);
    expect(state.storageDeleted).toBe(true);

    await sandbox.destroy("issue closed");
    expect(state.stopped).toEqual(["issue closed"]);
  });
});
