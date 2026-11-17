#!/usr/bin/env node
// Runs the Exact app in app/ with the build's settings, so nobody sets two variables by hand.
//   node scripts/exact-build.mjs build   production web build into app/dist
//   node scripts/exact-build.mjs test    the web tests, against the fixture backend (app/server/fixture.ts)
//   node scripts/exact-build.mjs dev     the dev loop, rebuilding on save
//   node scripts/exact-build.mjs agent "<op>"...  drives the app as Exact's agent does (needs AGENT_URL)
// AGENT_URL, the agent Worker's origin, is the one setting for people: build and dev fail without it. The WebSocket
// origin the build grants is derived from it here, because a grant is read at build time and holds no computation.
// Extra arguments go to Exact's verb. The Exact checkout comes from scripts/exact-setup.mjs ($EXACT, else .exact/).
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
};
const [name, ...rest] = process.argv.slice(2);
const exactVerb = verbs[name];
if (exactVerb === undefined)
  fail(`usage: exact-build.mjs <${Object.keys(verbs).join("|")}> [exact arguments]`);

// The tests run against the fixture backend on this checkout's own port, whatever the environment says.
const given = name === "test" ? `http://127.0.0.1:${fixturePort(root)}` : process.env.AGENT_URL;
if (given === undefined || given.trim() === "") {
  fail(
    "AGENT_URL is not set. Set it to the agent Worker's origin, e.g. AGENT_URL=https://agent.example.com " +
      `(http://127.0.0.1:<port> for a local Worker), then run \`${name}\` again.`,
  );
}
let origin;
try {
  const url = new URL(given.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http or https");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    throw new Error("it has a path");
  origin = url.origin;
} catch (error) {
  fail(`AGENT_URL=${given} is not an origin such as https://agent.example.com (${error.message}).`);
}
const socketOrigin = origin.replace(/^http/, "ws");

const setup = spawnSync("node", [resolve(root, "scripts/exact-setup.mjs")], {
  stdio: ["inherit", "pipe", "inherit"],
  encoding: "utf8",
});
if (setup.status !== 0) fail("the Exact checkout is not ready (see above)");
const exact = setup.stdout.trim().split("\n").at(-1);

// The build names itself by its commit, so a failure a client reports says which build it was.
const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" });
const build = process.env.APP_BUILD ?? (commit.status === 0 ? commit.stdout.trim() : "unnamed");

const result = spawnSync("bun", ["exact.mjs", ...exactVerb, ...rest], {
  cwd: resolve(root, "app"),
  stdio: "inherit",
  env: {
    ...process.env,
    EXACT: exact,
    EXACT_FEEDBACK: "0",
    AGENT_URL: origin,
    AGENT_SOCKET_URL: socketOrigin,
    APP_BUILD: build,
  },
});
process.exit(result.status ?? 1);
