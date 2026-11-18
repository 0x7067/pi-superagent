#!/usr/bin/env node
// Runs the Exact app in app/ with the build's settings, so nobody sets two variables by hand.
//   node scripts/exact-build.mjs build   production web build into app/dist
//   node scripts/exact-build.mjs test    the web tests, against the fixture backend (app/server/fixture.ts)
//   node scripts/exact-build.mjs test --shard <i>/<n>   the i-th of n shards of the tests (scripts/app-tests.mjs)
//   node scripts/exact-build.mjs dev     the dev loop, rebuilding on save
//   node scripts/exact-build.mjs agent "<op>"...  drives the app against AGENT_URL
//   node scripts/exact-build.mjs shot "<op>"...   drives the app against the owned fixture (for app-shot.mjs)
//   node scripts/exact-build.mjs exact <verb> ...  use the pin-checked Exact launcher directly
// Live commands set Exact's backend override. Only fixture commands inline a loopback address that
// Exact's app-server resolver can discover and start; a live drive can never start the fake server.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir, appTests, linkShardFixtures, shardTests } from "./app-tests.mjs";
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

// A shard: the tests scripts/app-tests.mjs assigns it, written to one file and run.
const shardAt = rest.indexOf("--shard");
if (shardAt !== -1) {
  const spec = rest[shardAt + 1] ?? "";
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (name !== "test" || index < 1 || index > count)
    fail(`--shard takes <i>/<n> with 1 <= i <= n, for test only (got "${spec}")`);
  const tests = appTests();
  const mine = shardTests(tests, index, count);
  linkShardFixtures();
  const file = `.shards/${index}-of-${count}.test.contract`;
  writeFileSync(resolve(appDir, file), mine.map((test) => test.text).join("\n"));
  console.error(
    `exact-build: shard ${index}/${count} runs ${mine.length} of ${tests.length} tests`,
  );
  rest.splice(shardAt, 2, file);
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
  } catch (error) {
    fail(
      `AGENT_URL=${given} is not an origin such as https://agent.example.com (${error.message}).`,
    );
  }
}

const setup = spawnSync(process.execPath, [resolve(root, "sandbox/exact-setup.mjs")], {
  stdio: ["inherit", "pipe", "inherit"],
  encoding: "utf8",
});
if (setup.status !== 0) fail("the Exact checkout is not ready (see above)");
const exact = setup.stdout.trim();

// The build names itself by its commit, so a failure a client reports says which build it was.
const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" });
const build = process.env.APP_BUILD ?? (commit.status === 0 ? commit.stdout.trim() : "unnamed");

const env = { ...process.env, EXACT: exact, EXACT_FEEDBACK: "0", APP_BUILD: build };
// A non-loopback origin also masks stale fixture settings in a developer's .env.local.
env.FIXTURE_URL = fixture ? origin : "https://backend.invalid";
env.FIXTURE_SOCKET_URL = env.FIXTURE_URL.replace(/^http/, "ws");
if (origin) env.EXACT_BACKEND_ORIGIN = origin;
if (name !== "shot") delete env.SUPERAGENT_FIXTURE_SCENARIO;

const result = spawnSync("bun", ["exact.mjs", ...exactVerb, ...rest], {
  cwd: resolve(root, "app"),
  stdio: "inherit",
  env,
});
process.exit(result.status ?? 1);
