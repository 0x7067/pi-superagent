#!/usr/bin/env node
// Print the pinned Exact checkout, provisioning it if needed. Images pass an install path;
// their optional EXACT_CACHE only applies if it already holds the pin. An explicit EXACT must match.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pinFile = new URL("./EXACT_COMMIT", import.meta.url);
const pin = readFileSync(pinFile, "utf8").trim();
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

if (!/^[0-9a-f]{40}$/.test(pin)) fail(`${fileURLToPath(pinFile)} must hold a full commit SHA`);

const given = process.env.EXACT;
if (given !== undefined && given !== "") {
  const dir = resolve(given);
  if (!existsSync(resolve(dir, "scripts/app-cli.mjs"))) fail(`EXACT=${dir} is no Exact checkout`);
  const actual = head(dir);
  if (actual !== pin) fail(`EXACT=${dir} is at ${actual || "an unknown commit"}, expected ${pin}`);
  console.log(dir);
  process.exit(0);
}

const cache = process.env.EXACT_CACHE;
if (cache && head(cache) === pin && existsSync(resolve(cache, "scripts/app-cli.mjs"))) {
  console.log(resolve(cache));
  process.exit(0);
}
const dir = resolve(
  process.argv[2] ??
    (cache ? resolve(homedir(), ".cache/pi-superagent/exact", pin) : resolve(root, ".exact")),
);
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
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const stage = resolve(parent, `${basename(dir)}.tmp-${process.pid}`);
  mkdirSync(stage);
  process.on("exit", () => rmSync(stage, { recursive: true, force: true }));
  run("git", ["init", "--quiet", stage]);
  run("git", ["-C", stage, "remote", "add", "origin", "https://github.com/expo/exact"]);
  run("git", ["-C", stage, "fetch", "--depth", "1", "--progress", "origin", pin]);
  run("git", ["-C", stage, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]);
  renameSync(stage, dir);
  if (head(dir) !== pin) fail(`fetched commit is not ${pin}`);
}
// Install Exact's JS dependencies before its CLI imports them. Bun's auto-install is disabled
// when this checkout is nested under a project that already has node_modules.
run("bun", ["install", "--frozen-lockfile"], { cwd: dir });
// Exact sets up Rust, wasm tools and Chromium after its CLI can load.
console.error(
  "exact-setup: running Exact's setup (Rust, wasm tools, Chromium; minutes on a cold machine)",
);
run("bun", ["scripts/exact.mjs", "setup"], { cwd: dir });
writeFileSync(marker, `${pin}\n`);
console.error("exact-setup: done");
console.log(dir);
