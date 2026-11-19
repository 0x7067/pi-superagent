import { describe, expect, it } from "vitest";
import { fileRuns } from "../src/sandbox/runs.ts";

/** A sandbox's files in a map, and processes that run while `alive` says so. */
function fakeSandbox(syncFiles = false) {
  const files = new Map<string, string>();
  const detachedFiles = new Map<string, string>();
  const started: string[] = [];
  const alive = new Set<string>();
  let publishPid = true;
  const port = {
    root: "/home/user",
    write: async (path: string, content: string | Uint8Array) => {
      files.set(path, typeof content === "string" ? content : new TextDecoder().decode(content));
    },
    readBytes: async (path: string) => {
      const text = files.get(path);
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    stat: async (path: string) =>
      files.has(path) ? { kind: "file" as const, size: 0, mtimeMs: 0 } : null,
  };
  const processes = {
    start: async (command: string) => {
      started.push(command);
      const handle = String(started.length);
      alive.add(handle);
      const pid = `${command.match(/'([^']+)\/run'/)?.[1]}/pid`;
      if (publishPid && !files.has(pid)) files.set(pid, handle);
      return handle;
    },
    running: async (handle: string) => alive.has(handle),
    ...(syncFiles
      ? {
          refresh: async () => {
            for (const [path, value] of detachedFiles) files.set(path, value);
            detachedFiles.clear();
          },
        }
      : {}),
  };
  return {
    files,
    detachedFiles,
    started,
    alive,
    runs: fileRuns(port, processes, () => 42),
    delayPid: () => {
      publishPid = false;
    },
  };
}

describe("runs kept in the sandbox's files", () => {
  const dir = "/home/user/.pi-runs/conv-call_1-0";

  it("starts a key's command once: a second start finds it started and starts no process", async () => {
    const sandbox = fakeSandbox();
    expect(await sandbox.runs.start("conv-call_1-0", "npm test", { cwd: "/home/user/repo" })).toBe(
      true,
    );
    expect(await sandbox.runs.start("conv-call_1-0", "npm test")).toBe(false);

    expect(sandbox.started).toHaveLength(1);
    expect(sandbox.started[0]).toContain(`sh '${dir}/run'`);
    expect(sandbox.files.get(`${dir}/cmd`)).toBe("npm test");
    // The runner takes a lock before it runs the command, so a start that reached the sandbox twice runs it once.
    expect(sandbox.files.get(`${dir}/run`)).toContain(`mkdir "$d/lock" 2>/dev/null || exit 0`);
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({
      status: "running",
      startedAt: 42,
    });
  });

  it("reattaches to the lock owner's process when a restart loses the start response", async () => {
    const sandbox = fakeSandbox();
    await sandbox.runs.start("conv-call_1-0", "sleep 120");
    // The process persists its own identity; the caller never needs to save a start response.
    expect(await sandbox.runs.start("conv-call_1-0", "sleep 120")).toBe(false);
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({
      status: "running",
      startedAt: 42,
    });
    sandbox.alive.clear();
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({ status: "lost", startedAt: 42 });
    expect(sandbox.started).toHaveLength(1);
  });

  it("gives a replayed launch time to publish its PID after an old interrupted attempt", async () => {
    const sandbox = fakeSandbox();
    sandbox.files.set(`${dir}/started`, "-60000");
    sandbox.delayPid();
    await sandbox.runs.start("conv-call_1-0", "sleep 120");
    // Only the unpublished temporary PID file is visible while the runner prepares its identity.
    sandbox.files.set(`${dir}/pid.tmp`, "");
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({
      status: "running",
      startedAt: -60000,
    });
    sandbox.files.set(`${dir}/pid`, "1");
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({
      status: "running",
      startedAt: -60000,
    });
  });

  it("reads a finished command's exit code and output, and a vanished one as lost", async () => {
    const sandbox = fakeSandbox();
    await sandbox.runs.start("conv-call_1-0", "npm test");
    sandbox.files.set(`${dir}/out`, "1 passing\n");
    sandbox.files.set(`${dir}/err`, "");
    sandbox.files.set(`${dir}/exit`, "0\n");
    expect(await sandbox.runs.result("conv-call_1-0")).toEqual({
      status: "done",
      result: { exitCode: 0, stdout: "1 passing\n", stderr: "" },
    });

    await sandbox.runs.start("conv-call_2-0", "sleep 600");
    sandbox.alive.clear();
    expect(await sandbox.runs.result("conv-call_2-0")).toEqual({ status: "lost", startedAt: 42 });
    expect(await sandbox.runs.result("conv-call_3-0")).toEqual({ status: "unknown" });
  });

  it("observes completion when a detached process wrote its result outside the workspace view", async () => {
    const sandbox = fakeSandbox(true);
    sandbox.delayPid();
    await sandbox.runs.start("conv-call_1-0", "exit 7");
    sandbox.detachedFiles.set(`${dir}/pid`, "1\n");
    sandbox.detachedFiles.set(`${dir}/exit`, "7\n");
    sandbox.alive.clear();

    expect(await sandbox.runs.result("conv-call_1-0")).toMatchObject({
      status: "done",
      result: { exitCode: 7 },
    });
    expect(await sandbox.runs.start("conv-call_1-0", "exit 7")).toBe(false);
    expect(sandbox.started).toHaveLength(1);
  });
});
