import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { SandboxExecutionEnv, type WaitClock } from "../src/sandbox/env.ts";
import { resolvePosixPath } from "../src/sandbox/posix.ts";
import type { SandboxExecResult } from "../src/sandbox/port.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;

describe("sandbox execution environment", () => {
  it("resolves relative, parent and absolute paths against the working directory", () => {
    expect(resolvePosixPath("/home/user", "repo/src/a.ts")).toBe("/home/user/repo/src/a.ts");
    expect(resolvePosixPath("/home/user/repo", "../other/./b.ts")).toBe("/home/user/other/b.ts");
    expect(resolvePosixPath("/home/user", "/etc/hosts")).toBe("/etc/hosts");
    expect(resolvePosixPath("/", "../..")).toBe("/");
  });

  it("writes a file and reads it back from the same sandbox", async () => {
    const sandboxes = new MemorySandboxes();
    const env = new SandboxExecutionEnv(sandboxes.provider("box"), "repo");
    expect(env.cwd).toBe("/home/user/repo");

    expect(await env.writeFile("notes/a.txt", "one\ntwo\n", context)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(sandboxes.text("box", "/home/user/repo/notes/a.txt")).toBe("one\ntwo\n");
    expect(await env.readTextFile("notes/a.txt", context)).toEqual({
      ok: true,
      value: "one\ntwo\n",
    });
    expect(await env.exists("notes/a.txt", context)).toEqual({ ok: true, value: true });
    expect(await env.exists("notes/missing.txt", context)).toEqual({ ok: true, value: false });

    const info = await env.fileInfo("notes/a.txt", context);
    expect(info).toMatchObject({ ok: true, value: { name: "a.txt", kind: "file", size: 8 } });
  });

  it("reports a missing file and a directory read as file errors", async () => {
    const sandboxes = new MemorySandboxes();
    const env = new SandboxExecutionEnv(sandboxes.provider("box"));
    await env.writeFile("dir/a.txt", "x", context);

    const missing = await env.readTextFile("nope.txt", context);
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });
    const directory = await env.readTextFile("dir", context);
    expect(directory).toMatchObject({ ok: false, error: { code: "is_directory" } });
  });

  it("reads a byte range and scans lines through a binary reader", async () => {
    const sandboxes = new MemorySandboxes();
    const env = new SandboxExecutionEnv(sandboxes.provider("box"));
    await env.writeFile("a.txt", "alpha\nbeta\ngamma\n", context);

    const opened = await env.openBinaryReader("a.txt", undefined, context);
    if (!opened.ok) throw opened.error;
    const bytes = await opened.value.read(6, 4, context);
    expect(bytes.ok && new TextDecoder().decode(bytes.value)).toBe("beta");
    const scan = await opened.value.scanLines({ startLine: 1, endLine: 2 }, context);
    expect(scan).toMatchObject({ ok: true, value: { newlines: 3, start: 6, end: 10 } });
  });

  it("runs a command in the working directory and passes its output to the caller", async () => {
    const sandboxes = new MemorySandboxes();
    sandboxes.run = () => ({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
    const env = new SandboxExecutionEnv(sandboxes.provider("box"), "repo");
    const output: string[] = [];

    const result = await env.exec(
      "npm test",
      {
        timeout: 90,
        env: { CI: "true" },
        onOutput: (text, _context, info) => output.push(`${info.stream}:${text}`),
      },
      context,
    );

    expect(result).toEqual({ ok: true, value: { exitCode: 3 } });
    expect(output).toEqual(["stdout:out\n", "stderr:err\n"]);
    // pi-durable counts the timeout in seconds; the sandbox takes milliseconds.
    expect(sandboxes.calls).toEqual([
      {
        sandboxId: "box",
        command: "npm test",
        cwd: "/home/user/repo",
        env: { CI: "true" },
        timeoutMs: 90_000,
      },
    ]);
  });

  // Code mode's image() saves each image a script shows into a directory of its own (pi-durable codemode outputDir):
  // a sandbox that could not make one left every image unsaved, its path never named.
  it("makes a temporary directory and file of its own on the sandbox, each new", async () => {
    const sandboxes = new MemorySandboxes();
    const env = new SandboxExecutionEnv(sandboxes.provider("box"), "repo");

    const first = await env.createTempDir("pi-codemode-", context);
    const second = await env.createTempDir("pi-codemode-", context);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value).toMatch(/^\/tmp\/pi-codemode-[0-9a-f-]{36}$/u);
    expect(second.value).not.toBe(first.value);
    // Made on the sandbox, for its owner alone, through its files rather than a shell command, whose flags differ.
    expect([...(sandboxes.directories.get("box") ?? [])]).toEqual([
      [first.value, 0o700],
      [second.value, 0o700],
    ]);
    expect(sandboxes.calls).toEqual([]);
    // An empty directory, as the sandbox lists it.
    const port = sandboxes.provider("box");
    expect(await port.list?.(second.value)).toEqual([]);
    expect((await port.stat("/tmp"))?.kind).toBe("directory");
    expect(await port.list?.("/tmp")).toContainEqual(
      expect.objectContaining({ name: second.value.slice("/tmp/".length), kind: "directory" }),
    );
    expect(await env.writeFile(`${first.value}/image-1.png`, "png", context)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(sandboxes.text("box", `${first.value}/image-1.png`)).toBe("png");

    const file = await env.createTempFile({ prefix: "out-", suffix: ".log" }, context);
    expect(file.ok).toBe(true);
    if (!file.ok) return;
    expect(file.value).toMatch(/^\/tmp\/tmp-[0-9a-f-]{36}\/out-[0-9a-f-]{36}\.log$/u);
    expect(sandboxes.text("box", file.value)).toBe("");
    // A destroyed sandbox keeps none of them for the next one under its id.
    await port.destroy("test");
    expect(await sandboxes.provider("box").stat(second.value)).toBeNull();
  });

  it("says why the sandbox could not make a temporary directory", async () => {
    const sandboxes = new MemorySandboxes();
    sandboxes.onMkdir = () => {
      throw new Error("EROFS: read-only file system, mkdir '/tmp'");
    };
    const env = new SandboxExecutionEnv(sandboxes.provider("box"));
    const made = await env.createTempDir(undefined, context);
    expect(made.ok).toBe(false);
    if (made.ok) return;
    expect(made.error.message).toContain("read-only file system");
  });

  it("gives every command its secret variables and masks them in the output", async () => {
    const sandboxes = new MemorySandboxes();
    sandboxes.run = () => ({ exitCode: 0, stdout: "token ghp_abc123\n", stderr: "ghp_abc123!\n" });
    const env = new SandboxExecutionEnv(sandboxes.provider("box"), undefined, {
      GH_TOKEN: "ghp_abc123",
    });
    const output: string[] = [];

    await env.exec(
      "gh pr view",
      { env: { CI: "true" }, onOutput: (text) => output.push(text) },
      context,
    );

    expect(sandboxes.calls[0]?.env).toEqual({ GH_TOKEN: "ghp_abc123", CI: "true" });
    expect(output).toEqual(["token ***\n", "***!\n"]);
  });

  it("reports a command the sandbox stopped at its deadline as a timeout", async () => {
    const sandboxes = new MemorySandboxes();
    sandboxes.run = () => ({ exitCode: 124, stdout: "", stderr: "command timed out after 1000ms" });
    const env = new SandboxExecutionEnv(sandboxes.provider("box"));

    const result = await env.exec("sleep 5", { timeout: 1 }, context);

    expect(result).toMatchObject({ ok: false, error: { code: "timeout" } });
  });

  it("quotes an argument vector into one shell command", async () => {
    const sandboxes = new MemorySandboxes();
    const env = new SandboxExecutionEnv(sandboxes.provider("box"));
    await env.exec(["sh", "-c", "echo 'it works'"], undefined, context);
    expect(sandboxes.calls[0]?.command).toBe(`'sh' '-c' 'echo '\\''it works'\\'''`);
  });

  describe("a tool call's command, which outlives a restart of the session", () => {
    /** A clock at `at` whose pause only lets other work run. */
    const clock = (at = 0): WaitClock => ({ now: () => at, sleep: () => Promise.resolve() });

    it("starts the command once, and the call run again after a restart waits for it and gets its result", async () => {
      const sandboxes = new MemorySandboxes();
      const finishing = Promise.withResolvers<SandboxExecResult>();
      sandboxes.run = () => finishing.promise;
      const port = sandboxes.provider("box");
      const output: string[] = [];

      // The first run of the call starts the command; the session restarts before it finishes.
      const first = new SandboxExecutionEnv(port, undefined, {}, clock()).forCall("conv-call_1");
      void first.exec("sleep 120 && date", undefined, context);
      // The call run again after the restart: a new environment, the same call.
      const again = new SandboxExecutionEnv(port, undefined, {}, clock()).forCall("conv-call_1");
      const result = again.exec(
        "sleep 120 && date",
        { onOutput: (text) => output.push(text) },
        context,
      );
      await Promise.resolve();
      finishing.resolve({ exitCode: 0, stdout: "Tue Nov 17 19:00:00 UTC 2026\n", stderr: "" });

      expect(await result).toEqual({ ok: true, value: { exitCode: 0 } });
      expect(output).toEqual(["Tue Nov 17 19:00:00 UTC 2026\n"]);
      expect(sandboxes.starts.map(({ key, command }) => ({ key, command }))).toEqual([
        { key: "conv-call_1-0", command: "sleep 120 && date" },
      ]);
    });

    it("gives a finished command's result to the call run again, without running it again", async () => {
      const sandboxes = new MemorySandboxes();
      sandboxes.run = () => ({ exitCode: 2, stdout: "", stderr: "failed\n" });
      const port = sandboxes.provider("box");
      const first = new SandboxExecutionEnv(port, undefined, {}, clock()).forCall("conv-call_2");
      expect(await first.exec("make", undefined, context)).toEqual({
        ok: true,
        value: { exitCode: 2 },
      });

      const output: string[] = [];
      const again = new SandboxExecutionEnv(port, undefined, {}, clock()).forCall("conv-call_2");
      expect(await again.exec("make", { onOutput: (text) => output.push(text) }, context)).toEqual({
        ok: true,
        value: { exitCode: 2 },
      });
      expect(output).toEqual(["failed\n"]);
      expect(sandboxes.starts).toHaveLength(1);
    });

    it("numbers each command of a call, so a call that runs two runs both", async () => {
      const sandboxes = new MemorySandboxes();
      const env = new SandboxExecutionEnv(
        sandboxes.provider("box"),
        undefined,
        {},
        clock(),
      ).forCall("conv-call_3");
      await env.exec("first", undefined, context);
      await env.exec("second", undefined, context);
      expect(sandboxes.starts.map(({ key }) => key)).toEqual(["conv-call_3-0", "conv-call_3-1"]);
    });

    it("reports a command that stopped without a result as an error before its deadline and a timeout after it", async () => {
      const sandboxes = new MemorySandboxes();
      sandboxes.run = () => Promise.reject(new Error("the sandbox was reset"));
      const port = sandboxes.provider("box");
      const early = new SandboxExecutionEnv(port, undefined, {}, clock(1_000)).forCall(
        "conv-call_4",
      );
      const late = new SandboxExecutionEnv(port, undefined, {}, clock(60_000)).forCall(
        "conv-call_5",
      );

      expect(await early.exec("sleep 30", { timeout: 30 }, context)).toMatchObject({
        ok: false,
        error: { code: "unknown", message: expect.stringContaining("without an exit status") },
      });
      expect(await late.exec("sleep 30", { timeout: 30 }, context)).toMatchObject({
        ok: false,
        error: { code: "timeout" },
      });
    });

    it.each(["start", "result"] as const)(
      "returns on cancellation while detached %s is pending",
      async (phase) => {
        const sandboxes = new MemorySandboxes();
        const pending = Promise.withResolvers<never>();
        const entered = Promise.withResolvers<void>();
        const port = sandboxes.provider("box");
        const runs = port.runs!;
        const keyedPort = {
          ...port,
          runs: {
            ...runs,
            [phase]: async () => {
              entered.resolve();
              return pending.promise;
            },
          },
        };
        const abort = new AbortController();
        const result = new SandboxExecutionEnv(keyedPort)
          .forCall("cancel")
          .exec("sleep 120", undefined, { ...context, abortSignal: abort.signal });
        await entered.promise;
        abort.abort();
        expect(await result).toMatchObject({ ok: false, error: { code: "aborted" } });
      },
    );

    it("runs commands attached, as before, when the call has no key", async () => {
      const sandboxes = new MemorySandboxes();
      await new SandboxExecutionEnv(sandboxes.provider("box")).exec("ls", undefined, context);
      expect(sandboxes.calls.map(({ command }) => command)).toEqual(["ls"]);
      expect(sandboxes.starts).toEqual([]);
    });
  });
});
