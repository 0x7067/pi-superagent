import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { sandboxLockfile } from "./sandbox-lockfile.mjs";

const root = resolve(import.meta.dirname, "..");
const cloudflareRequire = createRequire(import.meta.resolve("@cloudflare/vite-plugin"));
const WebSocket = createRequire(cloudflareRequire.resolve("miniflare"))("ws");

test("the sandbox fingerprint keeps dependency changes and omits the dev inspector patch", async () => {
  const lockfile = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  const patchEntry = lockfile.match(/^  '@cloudflare\/vite-plugin@([\d.]+)': ([a-f\d]+)$/m);
  assert.ok(patchEntry);
  const [, pluginVersion, patchHash] = patchEntry;
  const sandboxInputs = sandboxLockfile(lockfile);
  assert.ok(!sandboxInputs.includes(patchHash));
  assert.ok(sandboxInputs.includes(`'@cloudflare/vite-plugin@${pluginVersion}(`));
  const otherPatch = "a".repeat(patchHash.length);
  const patchedForAnotherReason = lockfile.replaceAll(patchHash, otherPatch);
  assert.equal(sandboxLockfile(patchedForAnotherReason), patchedForAnotherReason);
  const changedDependency = lockfile.replace(
    /^( +workerd: [0-9.]+\.)([0-9]+)$/m,
    (_, prefix, patch) => `${prefix}${Number(patch) + 1}`,
  );
  assert.notEqual(changedDependency, lockfile);
  assert.notEqual(sandboxLockfile(changedDependency), sandboxInputs);
});

test(
  "a Worker export change restarts Vite with a debugger attached",
  { timeout: 35_000 },
  async ({ signal }) => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-dev-inspector-"));
    let child;
    let closed;
    let socket;
    let log = "";
    try {
      await Promise.all([
        symlink(join(root, "node_modules"), join(cwd, "node_modules"), "junction"),
        mkdir(join(cwd, "app", "dist"), { recursive: true }),
        copyFile(join(root, "vite.config.ts"), join(cwd, "vite.config.ts")),
        writeFile(join(cwd, "package.json"), '{"type":"module"}'),
        writeFile(
          join(cwd, "wrangler.jsonc"),
          '{"name":"inspector-test","main":"worker.js","compatibility_date":"2026-09-23","env":{"verify":{}}}',
        ),
        writeFile(
          join(cwd, "worker.js"),
          'export default { fetch: () => new Response("before") };\n',
        ),
      ]);
      child = spawn(
        process.execPath,
        [join(root, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "0"],
        {
          cwd,
          env: {
            ...process.env,
            CLOUDFLARE_ENV: "verify",
            WRANGLER_REGISTRY_PATH: join(cwd, "registry"),
            NO_COLOR: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const output = new EventEmitter();
      closed = once(child, "close");
      child.once("close", () => output.emit("changed"));
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (data) => {
          log += data;
          output.emit("changed");
        });
      }

      // Startup and restart share the test's deadline. A child that exits still fails immediately.
      const until = async (read, failure) => {
        try {
          while (child.exitCode === null && child.signalCode === null) {
            const value = read();
            if (value) return value;
            await once(output, "changed", { signal });
          }
        } catch (error) {
          throw new Error(failure, { cause: error });
        }
        throw new Error(failure);
      };
      const base = await until(
        () => log.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0],
        "Vite did not start",
      );
      const read = async (pathname) => {
        const url = new URL(pathname, base);
        assert.equal(url.hostname, "127.0.0.1");
        // oxlint-disable-next-line eslint/no-restricted-globals -- Exercise only the Vite child process on loopback.
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2000) });
        assert.ok(response.ok);
        return response.text();
      };
      const debuggerTarget = async () => {
        const target = (await read("/__debug")).match(/ws=([^&"]+)/)?.[1];
        assert.ok(target, "Vite lists the Worker inspector");
        return decodeURIComponent(target);
      };
      assert.equal(await read("/"), "before");
      const target = await debuggerTarget();
      socket = new WebSocket(`ws://${target.replace("localhost:", "127.0.0.1:")}`, {
        origin: "http://localhost",
      });
      await once(socket, "open", { signal: AbortSignal.timeout(3000) });
      const reply = once(socket, "message", { signal: AbortSignal.timeout(3000) });
      socket.send(JSON.stringify({ id: 1, method: "Runtime.getIsolateId" }));
      const [data] = await reply;
      assert.equal(JSON.parse(data.toString()).id, 1);

      const update = join(cwd, ".worker.js.update");
      await writeFile(
        update,
        'export class AddedExport {}\nexport default { fetch: () => new Response("after") };\n',
      );
      // Publish one complete edit to the watcher. An in-place write can trigger multiple restarts.
      await rename(update, join(cwd, "worker.js"));
      await until(
        () => log.includes("Worker exports have changed.") && log.includes("server restarted."),
        "Vite did not restart with the debugger attached",
      );
      assert.equal(await read("/"), "after");
      assert.equal(await debuggerTarget(), target);
    } catch (error) {
      throw new Error(`Vite inspector regression test failed.\n${log}`, { cause: error });
    } finally {
      socket?.terminate();
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit", { signal: AbortSignal.timeout(3000) });
        child.kill();
        try {
          await exited;
        } catch {
          child.kill("SIGKILL");
        }
      }
      await closed;
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
