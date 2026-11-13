#!/usr/bin/env node
// Finds or installs the Exact checkout that app/ builds with, and prints its path.
//   EXACT unset: clones github.com/expo/exact into .exact/ at the commit in app/EXACT_COMMIT, runs its setup, and
//                prints .exact/. A checkout already at that commit is reused (setup runs again; it is idempotent).
//   EXACT set:   only verifies that the checkout's HEAD is that commit, and prints EXACT.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pin = readFileSync(resolve(root, "app/EXACT_COMMIT"), "utf8").trim();
const fail = (message) => {
  console.error(`exact-setup: ${message}`);
  process.exit(1);
};
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed`);
};
const head = (dir) => {
  const result = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
};

if (!/^[0-9a-f]{40}$/.test(pin)) fail("app/EXACT_COMMIT must hold a full commit SHA");

const given = process.env.EXACT;
if (given !== undefined && given !== "") {
  const dir = resolve(given);
  if (!existsSync(resolve(dir, "scripts/app-cli.mjs"))) fail(`EXACT=${dir} is no Exact checkout`);
  const actual = head(dir);
  if (actual !== pin)
    fail(`EXACT=${dir} is at ${actual || "an unknown commit"}, app/EXACT_COMMIT pins ${pin}`);
  console.log(dir);
  process.exit(0);
}

const dir = resolve(root, ".exact");
if (!existsSync(resolve(dir, ".git"))) {
  run("git", ["clone", "--quiet", "https://github.com/expo/exact", dir]);
}
if (head(dir) !== pin) {
  // A shallow or partial clone may lack the commit: fetch it by name.
  if (spawnSync("git", ["-C", dir, "cat-file", "-e", `${pin}^{commit}`]).status !== 0) {
    run("git", ["-C", dir, "fetch", "--quiet", "origin", pin]);
  }
  run("git", ["-C", dir, "-c", "advice.detachedHead=false", "checkout", "--quiet", pin]);
}
run("bun", ["scripts/exact.mjs", "setup"], {
  cwd: dir,
  env: { ...process.env, EXACT_FEEDBACK: "0" },
});
console.log(dir);
