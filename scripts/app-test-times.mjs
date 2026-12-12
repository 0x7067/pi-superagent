#!/usr/bin/env node
// Records how long each web app test takes into app/test-times.json, which fills CI's shards (scripts/app-tests.mjs),
// and drops the tests that are gone. A new test runs without a record, counted as the average.
//   node scripts/app-test-times.mjs [--missing] [--part <i>/<n>]
//   node scripts/app-test-times.mjs --ci-log <job.log> [<job.log> ...]
// Import completed, successful browser jobs from the same type of runner to reuse their test timings.
// --missing records only the tests the file lacks. --part records every n-th of them from the i-th, so several
// machines can share the work; each merges its times into the file it writes. The tests run as a shard runs them, all
// in one run, and a test's weight is the time from the previous test's result to its own, its browser launch
// included: the app build and runner start that a whole shard shares stay out of it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { appTests, timesFile, writeTestSelection } from "./app-tests.mjs";

const available = appTests();
const times = existsSync(timesFile) ? JSON.parse(readFileSync(timesFile, "utf8")) : {};
const args = process.argv.slice(2);

if (args[0] === "--ci-log") {
  const logs = args.slice(1);
  if (logs.length === 0 || logs.some((path) => path.startsWith("--")))
    throw new Error("usage: app-test-times.mjs --ci-log <job.log> [<job.log> ...]");
  const imported = new Map();
  for (const log of logs) {
    for (const [name, milliseconds] of ciTimings(log)) {
      if (imported.has(name)) throw new Error(`Test "${name}" appears in more than one CI log`);
      imported.set(name, milliseconds);
    }
  }
  const current = available.filter(({ name }) => imported.has(name));
  for (const { name } of current) times[name] = imported.get(name);
  if (current.length === 0) throw new Error("None of the logs tested cases in this checkout");
  writeTimes();
  console.log(
    `app-test-times: imported ${current.length} case timings from ${logs.length} job log(s)`,
  );
} else {
  await measureLocally();
}

function writeTimes() {
  const names = new Set(available.map((test) => test.name));
  const kept = Object.fromEntries(
    Object.entries(times)
      .filter(([name]) => names.has(name))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(timesFile, `${JSON.stringify(kept, null, 2)}\n`);
}

// The runner reports when the app is ready, then finishes each browser case in turn.
// Build and shared startup time are outside the measurement. A native-only skip has weight one.
function caseTimer() {
  let last;
  return (line, now) => {
    if (line.startsWith("web: app served")) last = now;
    const result = /^test "(.*)": (\S+)/u.exec(line);
    if (!result) return undefined;
    const [, name, outcome] = result;
    if (last !== undefined && now < last) throw new Error("Browser result timestamp went backward");
    const milliseconds =
      outcome === "skipped"
        ? 1
        : outcome === "ok" && last !== undefined
          ? Math.max(1, Math.round(now - last))
          : undefined;
    if (last !== undefined) last = now;
    return { name, outcome, milliseconds };
  };
}

function ciTimings(path) {
  const measured = new Map();
  const sections = new Map();
  let complete = 0;
  for (const row of readFileSync(path, "utf8").split(/\r?\n/u)) {
    // GitHub CLI prefixes the raw timestamped line with the job and the step.
    const match = /^(?:[^\t]*\t[^\t]*\t)?(\d{4}-\d{2}-\d{2}T\S+Z) (.*)$/u.exec(
      row.replace(/^\uFEFF/u, ""),
    );
    if (!match) continue;
    const [, stamp, message] = match;
    const [, worker = "", line] = /^(?:\[worker (\d+)\] )?(.*)$/u.exec(message);
    const now = Date.parse(stamp);
    if (!Number.isFinite(now)) continue;
    // A focused job runs several contracts. A child can fail before opening a timed section.
    if (line.startsWith("##[error]"))
      throw new Error(`CI job reported an error in ${path}: ${line}`);
    let section = sections.get(worker);
    if (line.startsWith("web: app served")) {
      if (section !== undefined) throw new Error(`Unfinished browser run in ${path}`);
      section = { passed: 0, skipped: 0, timeCase: caseTimer() };
      sections.set(worker, section);
    }
    if (section === undefined) continue;
    const summary = /^(\d+) passed, (\d+) failed(?:, (\d+) skipped)?$/u.exec(line);
    if (summary) {
      const [, passed, failed, skipped = "0"] = summary;
      if (
        Number(failed) !== 0 ||
        section.passed !== Number(passed) ||
        section.skipped !== Number(skipped)
      )
        throw new Error(`Failed or incomplete browser run in ${path}`);
      sections.delete(worker);
      complete += 1;
      continue;
    }
    const result = section.timeCase(line, now);
    if (result === undefined) continue;
    const { name, outcome, milliseconds } = result;
    if (milliseconds === undefined || measured.has(name))
      throw new Error(`Unexpected outcome for "${name}" in ${path}`);
    section[outcome === "ok" ? "passed" : "skipped"] += 1;
    measured.set(name, milliseconds);
  }
  if (complete === 0 || sections.size > 0 || measured.size === 0)
    throw new Error(`No complete browser timings in ${path}`);
  return measured;
}

async function measureLocally() {
  const part = args.indexOf("--part");
  const [index, count] = part === -1 ? [1, 1] : (args[part + 1] ?? "").split("/").map(Number);
  if (!(index >= 1 && index <= count)) {
    console.error("usage: app-test-times.mjs [--missing] [--part <i>/<n>]");
    process.exitCode = 1;
    return;
  }
  const tests = available
    .filter(({ name }) => !args.includes("--missing") || !(name in times))
    .filter((_, position) => position % count === index - 1);
  const measured = new Set();
  let status = 0;
  if (tests.length > 0) {
    const selection = writeTestSelection("timing", tests);
    try {
      const run = spawn(
        "node",
        [resolve(import.meta.dirname, "exact-build.mjs"), "test", selection.file],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const timeCase = caseTimer();
      let done = 0;
      const read = (line) => {
        const result = timeCase(line, performance.now());
        if (result === undefined) return;
        const { name, outcome, milliseconds } = result;
        if (milliseconds !== undefined) {
          times[name] = milliseconds;
          measured.add(name);
        }
        const shown = milliseconds === undefined ? outcome : `${milliseconds} ms`;
        console.error(`app-test-times: ${++done}/${tests.length} ${shown}  ${name}`);
      };
      for (const stream of [run.stdout, run.stderr])
        createInterface({ input: stream }).on("line", read);
      status = await new Promise((resolve) => run.on("close", (code) => resolve(code ?? 1)));
    } finally {
      selection.remove();
    }
  }
  writeTimes();
  // A test that failed or never ran keeps the time it had, and the run fails.
  const missing = tests.filter(({ name }) => !measured.has(name)).map(({ name }) => name);
  if (missing.length > 0 || status !== 0) {
    console.error(
      `app-test-times: the run exited ${status} and measured no time for ${missing.length} test(s); ` +
        `run them with pnpm app:test to see why:\n  ${missing.join("\n  ")}`,
    );
    process.exitCode = 1;
  }
}
