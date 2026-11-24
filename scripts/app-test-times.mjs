#!/usr/bin/env node
// Records how long each web app test takes into app/test-times.json, which fills CI's shards (scripts/app-tests.mjs),
// and drops the tests that are gone. A new test runs without a record, counted as the average.
//   node scripts/app-test-times.mjs [--missing] [--part <i>/<n>]
// --missing records only the tests the file lacks. --part records every n-th of them from the i-th, so several
// machines can share the work; each merges its times into the file it writes. The tests run as a shard runs them, all
// in one run, and a test's weight is the time from the previous test's result to its own, its browser launch
// included: the app build and runner start that a whole shard shares stay out of it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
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
const failed = [];
try {
  if (tests.length > 0) {
    writeFileSync(resolve(appDir, file), tests.map((test) => test.text).join("\n"));
    const run = spawn("node", [resolve(import.meta.dirname, "exact-build.mjs"), "test", file], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // The runner prints `web: app served at …` once the app is up, then `test "<name>": ok` as each test ends.
    let last;
    let done = 0;
    const read = (line) => {
      const now = performance.now();
      if (line.startsWith("web: app served")) last = now;
      const result = /^test "(.*)": (\S+)/.exec(line);
      if (!result) return;
      const [, name, status] = result;
      // A test of another host than the web's is skipped here, as in CI's shards, and costs nothing.
      if (status === "skipped") times[name] = 1;
      else if (status === "ok" && last !== undefined)
        times[name] = Math.max(1, Math.round(now - last));
      else failed.push(name);
      if (last !== undefined) last = now;
      done += 1;
      console.error(`app-test-times: ${done}/${tests.length} ${times[name] ?? status} ms  ${name}`);
    };
    for (const stream of [run.stdout, run.stderr])
      createInterface({ input: stream }).on("line", read);
    await new Promise((resolve) => run.on("close", resolve));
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
const missing = tests.filter((test) => !(test.name in kept)).map((test) => test.name);
if (missing.length > 0) {
  console.error(
    `app-test-times: no time for ${missing.length} test(s), ${failed.length} of them failed; ` +
      `run them with pnpm app:test to see why:\n  ${missing.join("\n  ")}`,
  );
  process.exit(1);
}
