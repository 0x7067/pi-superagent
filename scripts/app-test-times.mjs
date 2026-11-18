#!/usr/bin/env node
// Records how long each web app test takes alone into app/test-times.json, which fills CI's shards
// (scripts/app-tests.mjs), and drops the tests that are gone. A new test runs without a record, counted as the average.
//   node scripts/app-test-times.mjs [--missing] [--part <i>/<n>]
// --missing records only the tests the file lacks. --part records every n-th of them from the i-th, so several
// machines can share the work; each merges its times into the file it writes. A weight is the time of one case, including its browser launch, after
// subtracting the app build and runner startup shared by a whole shard.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { appDir, appTests, linkShardFixtures, timesFile } from "./app-tests.mjs";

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
linkShardFixtures();
const file = `.shards/timing-${process.pid}.test.contract`;
const runAlone = (text, label) => {
  writeFileSync(resolve(appDir, file), text);
  const started = performance.now();
  const run = spawnSync("node", [resolve(import.meta.dirname, "exact-build.mjs"), "test", file], {
    stdio: "ignore",
  });
  if (run.status !== 0) {
    throw new Error(`app-test-times: "${label}" failed; run it with pnpm app:test to see why`);
  }
  return Math.round(performance.now() - started);
};
try {
  if (tests.length > 0) {
    // Exact can run an empty contract. Warm the build, then measure what every invocation pays before a case runs.
    runAlone("", "warm-up");
    const overhead = runAlone("", "empty contract");
    for (const [done, test] of tests.entries()) {
      times[test.name] = Math.max(1, runAlone(test.text, test.name) - overhead);
      console.error(
        `app-test-times: ${done + 1}/${tests.length} ${times[test.name]} ms  ${test.name}`,
      );
    }
  }
} finally {
  rmSync(resolve(appDir, file), { force: true });
}
// Only tests that still exist, by name, so the file's diff shows what changed.
const names = new Set(appTests().map((test) => test.name));
const kept = Object.fromEntries(
  Object.entries(times)
    .filter(([name]) => names.has(name))
    .sort(([a], [b]) => a.localeCompare(b)),
);
writeFileSync(timesFile, `${JSON.stringify(kept, null, 2)}\n`);
