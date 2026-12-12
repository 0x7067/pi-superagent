#!/usr/bin/env node
// Runs the Exact app in app/ with the build's settings, so nobody sets two variables by hand.
//   node scripts/exact-build.mjs build   production web build into app/dist
//   node scripts/exact-build.mjs test    the web tests, against the fixture backend (app/server/fixture.ts)
//   node scripts/exact-build.mjs test --case "<name>"...   run named cases with their normal settings
//   node scripts/exact-build.mjs test --shard <i>/<n>   the i-th of n shards of the tests (scripts/app-tests.mjs)
//   node scripts/exact-build.mjs dev     the dev loop, rebuilding on save
//   node scripts/exact-build.mjs agent "<op>"...  drives the app against AGENT_URL
//   node scripts/exact-build.mjs shot "<op>"...   drives the app against the owned fixture (for app-shot.mjs)
//   node scripts/exact-build.mjs exact <verb> ...  use the pin-checked Exact launcher directly
// Live commands set Exact's backend override. Only fixture commands inline a loopback address that
// Exact's app-server resolver can discover and start; a live drive can never start the fake server.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir, appTests, shardTests, writeTestSelection } from "./app-tests.mjs";
import { exactBunCommand } from "./exact-bun.mjs";
import { fixturePort } from "./fixture-port.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error(`exact-build: ${message}`);
  process.exit(1);
};

const verbs = {
  build: ["web-build", "--out", "dist"],
  test: ["test", "web"],
  dev: ["web"],
  agent: ["agent", "web"],
  shot: ["agent", "web", "--storage", "superagent-shot", "--reset-storage"],
  exact: [],
};
const [name, ...rest] = process.argv.slice(2);
const exactVerb = verbs[name];
if (exactVerb === undefined)
  fail(`usage: exact-build.mjs <${Object.keys(verbs).join("|")}> [exact arguments]`);
if (name === "exact" && rest[0] === "update") {
  fail(
    "This app owns its launcher. Update sandbox/EXACT_COMMIT and follow docs/research/exact-upgrade.md.",
  );
}

let selectedTests;
if (name === "test" && rest.includes("--case")) {
  const usage = 'use pnpm app:test --case "<name>" (repeat --case for more names)';
  if (rest.length % 2 !== 0) fail(usage);
  const names = new Set();
  for (let at = 0; at < rest.length; at += 2) {
    const title = rest[at + 1];
    if (rest[at] !== "--case" || title.trim() === "") fail(usage);
    names.add(title);
  }
  const tests = appTests();
  const selected = [...names].map((title) => {
    const matches = tests.filter((test) => test.name === title);
    if (matches.length === 0) fail(`no browser case named ${JSON.stringify(title)}`);
    if (matches.length > 1) fail(`more than one browser case is named ${JSON.stringify(title)}`);
    return matches[0];
  });
  selectedTests = { label: "cases", tests: selected, at: 0 };
  rest.splice(0);
}

// A shard: the tests scripts/app-tests.mjs assigns it, written to one file and run.
const shardAt = rest.indexOf("--shard");
if (shardAt !== -1) {
  const spec = rest[shardAt + 1] ?? "";
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (name !== "test" || index < 1 || index > count)
    fail(`--shard takes <i>/<n> with 1 <= i <= n, for test only (got "${spec}")`);
  rest.splice(shardAt, 2);
  const all = appTests();
  const files = new Set(rest.map((arg) => arg.replace(/^app\//, "")));
  for (const file of files) {
    if (!all.some((test) => test.file === file)) fail("Unknown or empty test file: " + file);
  }
  const tests = files.size ? all.filter((test) => files.has(test.file)) : all;
  const mine = shardTests(tests, index, count);
  selectedTests = { label: `shard-${index}-of-${count}`, tests: mine, at: 0 };
  console.error(
    `exact-build: shard ${index}/${count} runs ${mine.length} of ${tests.length} tests`,
  );
  rest.splice(0);
}

// CI's focused run and local file runs name App contracts directly. Check those before starting Exact.
if (
  name === "test" &&
  selectedTests === undefined &&
  rest.every(
    (arg) => !arg.startsWith("-") && arg.endsWith(".test.contract") && !/[*?[{]/u.test(arg),
  )
) {
  const appPrefix = `${basename(appDir)}/`;
  const missing = rest.find((arg) => {
    // The CI selector prefixes the app directory, which Exact also accepts from inside the app.
    const candidates = arg.startsWith(appPrefix) ? [arg, arg.slice(appPrefix.length)] : [arg];
    return candidates.every(
      (file) => statSync(resolve(appDir, file), { throwIfNoEntry: false })?.isFile() !== true,
    );
  });
  if (missing !== undefined) fail(`no App test file ${JSON.stringify(missing)}`);
}

const fixture =
  name === "test" ||
  name === "shot" ||
  (name === "exact" && ["test", "verify"].includes(rest[0]) && !process.env.AGENT_URL);
const given = fixture ? `http://127.0.0.1:${fixturePort(root)}` : process.env.AGENT_URL?.trim();
if (!given && name !== "exact") {
  fail(
    "AGENT_URL is not set. Set it to the agent Worker's origin, e.g. AGENT_URL=https://agent.example.com " +
      `(http://127.0.0.1:<port> for a local Worker), then run \`${name}\` again.`,
  );
}
let origin;
if (given) {
  try {
    const url = new URL(given);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http or https");
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw new Error("it has credentials, a path, query or fragment");
    origin = url.origin;
  } catch {
    fail("AGENT_URL must be an HTTP(S) origin without credentials, a path, query or fragment.");
  }
}

// The build names itself by its commit, so a failure a client reports says which build it was.
const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" });
const build = process.env.APP_BUILD ?? (commit.status === 0 ? commit.stdout.trim() : "unnamed");

const env = { ...process.env, EXACT_FEEDBACK: "0", APP_BUILD: build };
// A non-loopback origin also masks stale fixture settings in a developer's .env.local.
env.FIXTURE_URL = fixture ? origin : "https://backend.invalid";
env.FIXTURE_SOCKET_URL = env.FIXTURE_URL.replace(/^http/, "ws");
if (origin) env.EXACT_BACKEND_ORIGIN = origin;
if (name !== "shot") delete env.SUPERAGENT_FIXTURE_SCENARIO;

env.PI_EXACT_SUPERVISED_BUN = "1";
const bun = exactBunCommand(env, appDir);
let selection;
let child;
const interrupt = () => child?.kill("SIGINT");
const terminate = () => child?.kill("SIGTERM");
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
try {
  // No generated files exist during startup probes, which can be interrupted.
  if (selectedTests) {
    selection = writeTestSelection(selectedTests.label, selectedTests.tests);
    rest.splice(selectedTests.at, 0, selection.file);
  }
  child = spawn(bun, [resolve(import.meta.dirname, "exact-run.mjs"), ...exactVerb, ...rest], {
    cwd: appDir,
    stdio: "inherit",
    env,
  });
  const [status, signal] = await once(child, "close");
  process.exitCode = status ?? (signal === null ? 1 : 128 + constants.signals[signal]);
} finally {
  selection?.remove();
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}
