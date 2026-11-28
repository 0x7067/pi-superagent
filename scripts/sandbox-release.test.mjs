import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sandboxReleaseTag } from "./sandbox-release.mjs";

test("the sandbox release follows the selected Worker's build inputs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sandbox-release-"));
  const previous = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { force: true, recursive: true });
  });
  const write = (path, text) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const tag = (pinImage = false, environment = "") =>
    sandboxReleaseTag("test-sandbox", pinImage, environment);
  write(
    "wrangler.sandboxes.jsonc",
    JSON.stringify({
      name: "test-sandbox",
      main: "src/worker.ts",
      compatibility_date: "2025-01-01",
      env: { verify: { main: "src/verify.ts" } },
    }),
  );
  write(
    "src/worker.ts",
    'export { request } from "./bridge"; import type { T } from "./types.ts";',
  );
  write("src/bridge.ts", 'export const request = () => import("./runtime.json");');
  write("src/runtime.json", '{"value":1}');
  write("src/types.ts", "export type T = number;");
  write("src/verify.ts", 'export { stub } from "./verifier.ts";');
  write("src/verifier.ts", "export const stub = 1;");
  write("vite.sandboxes.config.ts", 'import "./scripts/staging.mjs";');
  write("scripts/staging.mjs", "export const resource = 1;");
  write("src/sandbox/agent-only.ts", "export const x = 1;");
  write("browser/Dockerfile", "FROM scratch\n");
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  git("init", "--quiet");
  git("add", ".");
  git("commit", "-m", "fixture");

  const initial = tag();
  const pinned = tag(true);
  const verify = tag(false, "verify");
  assert.match(initial, /^[0-9a-f]{12}$/);
  assert.equal(initial, pinned);
  assert.notEqual(verify, initial);

  write("src/types.ts", "export type T = string;");
  write("src/sandbox/agent-only.ts", "export const x = 2;");
  write("src/verifier.ts", "export const stub = 2;");
  assert.equal(tag(), initial);
  assert.notEqual(tag(false, "verify"), verify);

  write("browser/Dockerfile", "FROM scratch\n# local edit\n");
  assert.equal(tag(true), pinned);
  assert.notEqual(tag(), initial);
  git("restore", "browser/Dockerfile");

  write("src/runtime.json", '{"value":2}');
  assert.notEqual(tag(), initial);
  git("restore", "src/runtime.json");

  write("scripts/staging.mjs", "export const resource = 2;");
  assert.notEqual(tag(), initial);
  assert.equal(git("diff", "--cached", "--name-only"), "");
});
