#!/usr/bin/env node
// Records how long each web app test takes alone into app/test-times.json, which fills CI's shards
// (scripts/app-tests.mjs), and drops the tests that are gone. A new test runs without a record, counted as the average.
//   node scripts/app-test-times.mjs [--missing] [--part <i>/<n>]
// --missing records only the tests the file lacks. --part records every n-th of them from the i-th, so several
// machines can share the work; each merges its times into the file it writes. A time is the whole run of that one
// test, its launch included.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { appDir, appTests, timesFile } from "./app-tests.mjs";

const at = process.argv.indexOf("--part");
const [index, count] = at === -1 ? [1, 1] : (process.argv[at + 1] ?? "").split("/").map(Number);
if (!(index >= 1 && index <= count)) {
  console.error("usage: app-test-times.mjs [--missing] [--part <i>/<n>]");
  process.exit(1);
}

const times = existsSync(timesFile) ? JSON.parse(readFileSync(timesFile, "utf8")) : {};
const tests = appTests()
  .filter((test) => !process.argv.includes("--missing") || !(test.name in times))
  .filter((_, position) => position % count === index - 1);
mkdirSync(resolve(appDir, ".shards"), { recursive: true });
const file = ".shards/alone.test.contract";
const runAlone = (test) => {
  writeFileSync(resolve(appDir, file), test.text);
  const started = performance.now();
  const run = spawnSync("node", [resolve(import.meta.dirname, "exact-build.mjs"), "test", file], {
    stdio: "ignore",
  });
  if (run.status !== 0) {
    console.error(`app-test-times: "${test.name}" failed; run it with pnpm app:test to see why`);
    process.exit(1);
  }
  return Math.round(performance.now() - started);
};
// The first run compiles the app and Exact's test runner; it is not counted.
if (tests.length > 0) runAlone(tests[0]);
for (const [done, test] of tests.entries()) {
  times[test.name] = runAlone(test);
  console.error(`app-test-times: ${done + 1}/${tests.length} ${times[test.name]} ms  ${test.name}`);
}
// Only tests that still exist, by name, so the file's diff shows what changed.
const names = new Set(appTests().map((test) => test.name));
const kept = Object.fromEntries(
  Object.entries(times)
    .filter(([name]) => names.has(name))
    .sort(([a], [b]) => a.localeCompare(b)),
);
writeFileSync(timesFile, `${JSON.stringify(kept, null, 2)}\n`);
