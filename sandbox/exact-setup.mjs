#!/usr/bin/env node
// Print the pinned Exact checkout, provisioning it if needed. Images pass an install path;
// their optional EXACT_CACHE only applies if it already holds the pin. An explicit EXACT must match.
// Otherwise every checkout of this repository on the machine shares one install per pin,
// ~/.cache/pi-superagent/exact/<pin>, so a new worktree builds nothing another one already built. A checkout that
// already holds a ready .exact/checkouts/<pin> keeps using it, and EXACT_PRIVATE=1 installs there.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [destination, pinArgument] = process.argv.slice(2);
const pinFile = resolve(pinArgument ?? fileURLToPath(new URL("./EXACT_COMMIT", import.meta.url)));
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

if (!/^[0-9a-f]{40}$/.test(pin)) fail(`${pinFile} must hold a full commit SHA`);

const given = process.env.EXACT;
const legacyPin = readFileSync(new URL("./EXACT_LEGACY_COMMIT", import.meta.url), "utf8").trim();
// Existing Linux sandboxes export this exact path and revision as a toolchain hint.
const legacyImage = given === "/opt/exact" && head(given) === legacyPin;
if (given && !legacyImage) {
  const dir = resolve(given);
  if (!existsSync(resolve(dir, "scripts/app-cli.mjs"))) fail(`EXACT=${dir} is no Exact checkout`);
  const actual = head(dir);
  if (actual !== pin) fail(`EXACT=${dir} is at ${actual || "an unknown commit"}, expected ${pin}`);
  console.log(dir);
  process.exit(0);
}

const cache = process.env.EXACT_CACHE || (legacyImage ? given : undefined);
if (cache && head(cache) === pin && existsSync(resolve(cache, "scripts/app-cli.mjs"))) {
  console.log(resolve(cache));
  process.exit(0);
}
const marker = ".setup-complete";
const ready = (dir) =>
  head(dir) === pin &&
  existsSync(resolve(dir, marker)) &&
  readFileSync(resolve(dir, marker), "utf8").trim() === pin;
const local = resolve(root, ".exact", "checkouts", pin);
const shared = resolve(homedir(), ".cache/pi-superagent/exact", pin);
const dir = resolve(
  destination ?? (process.env.EXACT_PRIVATE === "1" || ready(local) ? local : shared),
);
const complete = () => ready(dir);
const parent = dirname(dir);
const prefix = `${basename(dir)}.tmp-`;
mkdirSync(parent, { recursive: true });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};
// What an installer that died left: its stage (<pin>.tmp-<pid>-…) and its claim on the lock (<pin>.lock.<pid>).
for (const entry of readdirSync(parent)) {
  const left = [prefix, `${basename(dir)}.lock.`].find((start) => entry.startsWith(start));
  if (left === undefined) continue;
  const pid = Number(/^(\d+)(-|$)/.exec(entry.slice(left.length))?.[1]);
  if (Number.isSafeInteger(pid) && pid > 0 && !alive(pid))
    rmSync(resolve(parent, entry), { recursive: true, force: true });
}

const useReady = () => {
  if (!existsSync(dir)) return;
  if (!complete()) fail(`${dir} exists but is not a ready checkout at ${pin}`);
  console.error(`exact-setup: ${dir} is ready at ${pin.slice(0, 12)}`);
  console.log(dir);
  process.exit(0);
};
useReady();

// One installer per checkout at a time. The others wait for its checkout rather than fetch and set up their own,
// which would download Chromium again and race on the machine's Rust toolchain. A lock whose process is gone is
// taken over; should two installers ever both hold it, the publish below still keeps one whole checkout.
// The lock is a file holding its owner's process ID and start time, linked into place whole so no one reads it half
// written. The start time tells the owner from a later process that got its ID, after a reboot for instance.
const started = (pid) => {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
};
const lock = `${dir}.lock`;
const claim = `${lock}.${process.pid}`;
writeFileSync(claim, `${process.pid}\n${started(process.pid)}\n`);
const owner = () => {
  try {
    const [pid, start = ""] = readFileSync(lock, "utf8").split("\n");
    return { pid: Number(pid), start };
  } catch {
    return { pid: 0, start: "" };
  }
};
let waiting = false;
for (;;) {
  try {
    linkSync(claim, lock);
    break;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const holder = owner();
  if (
    holder.pid > 0 &&
    (!alive(holder.pid) || (holder.start && started(holder.pid) !== holder.start))
  ) {
    rmSync(lock, { force: true });
    continue;
  }
  if (!waiting)
    console.error(`exact-setup: waiting for process ${holder.pid}, which installs ${dir}`);
  waiting = true;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}
rmSync(claim);
process.on("exit", () => {
  if (owner().pid === process.pid) rmSync(lock, { force: true });
});
useReady();

// Publish only after setup; concurrent installers can use the winner without replacing its checkout.
const stage = mkdtempSync(resolve(parent, `${prefix}${process.pid}-`));
process.on("exit", () => rmSync(stage, { recursive: true, force: true }));
console.error(`exact-setup: fetching expo/exact at ${pin.slice(0, 12)} (one commit, no history)`);
run("git", ["init", "--quiet", stage]);
run("git", ["-C", stage, "remote", "add", "origin", "https://github.com/expo/exact"]);
run("git", ["-C", stage, "fetch", "--depth", "1", "--progress", "origin", pin]);
run("git", ["-C", stage, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]);
if (head(stage) !== pin) fail(`fetched commit is not ${pin}`);
// Install Exact's JS dependencies before its CLI imports them. Bun's auto-install is disabled
// when this checkout is nested under a project that already has node_modules.
run("bun", ["install", "--frozen-lockfile"], { cwd: stage });
// Exact sets up Rust, wasm tools and Chromium after its CLI can load.
console.error(
  "exact-setup: running Exact's setup (Rust, wasm tools, Chromium; minutes on a cold machine)",
);
const tools = resolve(stage, ".tools");
const toolBin = resolve(tools, "bin");
mkdirSync(toolBin, { recursive: true });
run("bun", ["scripts/exact.mjs", "setup"], {
  cwd: stage,
  env: {
    EXACT: stage,
    CARGO_INSTALL_ROOT: tools,
    PATH: [toolBin, toolPath].join(delimiter),
    // Playwright otherwise garbage-collects browsers for other installed SDKs.
    PLAYWRIGHT_BROWSERS_PATH: resolve(tools, "browsers"),
  },
});
// Exact skips installing wasm-bindgen when the same version is already on PATH.
// Capture that binary too, so a later SDK install cannot change what this checkout runs.
const bindgen = process.platform === "win32" ? "wasm-bindgen.exe" : "wasm-bindgen";
const localBindgen = resolve(toolBin, bindgen);
if (!existsSync(localBindgen)) {
  const installed = toolPath
    .split(delimiter)
    .map((path) => resolve(path, bindgen))
    .find(existsSync);
  if (!installed) fail("Exact setup did not provide wasm-bindgen");
  copyFileSync(installed, localBindgen);
}
writeFileSync(resolve(stage, marker), `${pin}\n`);
try {
  renameSync(stage, dir);
} catch (error) {
  if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !complete()) throw error;
}
console.error("exact-setup: done");
console.log(dir);
