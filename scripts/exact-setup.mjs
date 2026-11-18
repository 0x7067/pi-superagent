#!/usr/bin/env node
// Finds or installs the Exact checkout that app/ builds with, and prints its path.
//   EXACT unset: fetches only the commit in sandbox/EXACT_COMMIT of github.com/expo/exact into .exact/ (no history), runs
//                Exact's setup, writes .exact/.setup-complete last, and prints .exact/. A checkout at that commit with
//                the marker is reused untouched; a partial or wrong-commit one is redone.
//   EXACT set:   only verifies that the checkout's HEAD is that commit, and prints EXACT.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pinFile = "sandbox/EXACT_COMMIT";
const pin = readFileSync(resolve(root, pinFile), "utf8").trim();
const fail = (message) => {
  console.error(`exact-setup: ${message}`);
  process.exit(1);
};
// rustup's own cargo and rustc come first: a version manager's shim (mise) ignores the RUSTUP_TOOLCHAIN that Exact
// sets to pick its nightly, and Exact's setup then fails to find the nightly's sources.
const cargoBin = resolve(process.env.CARGO_HOME ?? resolve(homedir(), ".cargo"), "bin");
const toolPath = [cargoBin, process.env.PATH ?? ""].join(delimiter);
const run = (command, args, options = {}) => {
  // stdin closed so nothing can wait on a prompt; stdout joins stderr so progress shows even when stdout is captured.
  const result = spawnSync(command, args, {
    stdio: ["ignore", 2, 2],
    ...options,
    env: {
      ...process.env,
      PATH: toolPath,
      EXACT_FEEDBACK: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...options.env,
    },
  });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed`);
};
const head = (dir) => {
  // Without its own .git, git would walk up and report this repository's HEAD.
  if (!existsSync(resolve(dir, ".git"))) return "";
  const result = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
};

if (!/^[0-9a-f]{40}$/.test(pin)) fail(`${pinFile} must hold a full commit SHA`);

const given = process.env.EXACT;
if (given !== undefined && given !== "") {
  const dir = resolve(given);
  if (!existsSync(resolve(dir, "scripts/app-cli.mjs"))) fail(`EXACT=${dir} is no Exact checkout`);
  const actual = head(dir);
  if (actual !== pin)
    fail(`EXACT=${dir} is at ${actual || "an unknown commit"}, ${pinFile} pins ${pin}`);
  console.log(dir);
  process.exit(0);
}

const dir = resolve(root, ".exact");
const marker = resolve(dir, ".setup-complete");
const complete = () =>
  head(dir) === pin && existsSync(marker) && readFileSync(marker, "utf8").trim() === pin;

if (complete()) {
  console.error(`exact-setup: ${dir} is ready at ${pin.slice(0, 12)}`);
  console.log(dir);
  process.exit(0);
}

// Everything below prints to stderr, so a caller reading stdout gets only the path at the end.
if (head(dir) !== pin) {
  // Missing, partial (an interrupted fetch has no HEAD) or at another commit: start the checkout over.
  console.error(`exact-setup: fetching expo/exact at ${pin.slice(0, 12)} (one commit, no history)`);
  rmSync(dir, { recursive: true, force: true });
  // Fetch into a staging directory of its own and move it into place when complete, so a git process orphaned by a
  // killed earlier run can never write into this run's checkout.
  for (const entry of readdirSync(root))
    if (entry.startsWith(".exact.tmp-"))
      rmSync(resolve(root, entry), { recursive: true, force: true });
  const stage = resolve(root, `.exact.tmp-${process.pid}`);
  mkdirSync(stage);
  run("git", ["init", "--quiet", stage]);
  run("git", ["-C", stage, "remote", "add", "origin", "https://github.com/expo/exact"]);
  run("git", ["-C", stage, "fetch", "--depth", "1", "--progress", "origin", pin]);
  run("git", ["-C", stage, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]);
  renameSync(stage, dir);
  if (head(dir) !== pin) fail(`fetched commit is not ${pin}`);
}
// Exact's own setup installs Rust, wasm tools and Chromium; it is idempotent, so an interrupted run is redone.
console.error(
  "exact-setup: running Exact's setup (Rust, wasm tools, Chromium; minutes on a cold machine)",
);
run("bun", ["scripts/exact.mjs", "setup"], { cwd: dir });
writeFileSync(marker, `${pin}\n`);
console.error("exact-setup: done");
console.log(dir);
