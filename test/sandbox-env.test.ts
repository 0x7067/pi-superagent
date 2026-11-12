import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { resolvePosixPath, SandboxExecutionEnv } from "../src/sandbox/env.ts";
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
});
