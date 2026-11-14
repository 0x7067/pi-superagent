// Refuses a deploy unless the last build was made for the expected Worker name.
// Usage: node scripts/assert-deploy-target.mjs <expected-worker-name>
// The build records its deploy target in .wrangler/deploy/config.json, which points at the built wrangler.json; that
// file is followed rather than a fixed path, so a changed build layout still gets checked.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const expected = process.argv[2];
if (!expected) {
  fail("usage: node scripts/assert-deploy-target.mjs <expected-worker-name>");
}

const redirectPath = resolve(".wrangler/deploy/config.json");
const redirect = readJson(redirectPath, "no deploy redirect; run the build first");
if (typeof redirect.configPath !== "string") {
  fail(`${redirectPath} names no configPath`);
}
const builtPath = resolve(dirname(redirectPath), redirect.configPath);
const built = readJson(builtPath, "no built wrangler config; run the build first");

if (built.name !== expected) {
  fail(`refusing to deploy: built for "${built.name}", expected "${expected}"`);
}
console.log(`deploy target: ${built.name}`);

/** Reads and parses a JSON file, failing with `message` when it is missing or unreadable. */
function readJson(path, message) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`${path}: ${message}`);
  }
}

/** Prints a one-line message to stderr and exits 1. */
function fail(message) {
  console.error(message);
  process.exit(1);
}
