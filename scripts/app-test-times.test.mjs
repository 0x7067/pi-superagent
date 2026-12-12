import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const job = (lines) =>
  lines
    .map(([second, line]) => `2026-11-28T22:00:${String(second).padStart(2, "0")}.0000000Z ${line}`)
    .join("\n");

async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-app-timing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, "scripts");
  const app = join(root, "app");
  await Promise.all([mkdir(scripts), mkdir(app)]);
  const manifest = join(app, "test-times.json");
  await Promise.all([
    ...["app-test-times.mjs", "app-tests.mjs"].map((name) =>
      copyFile(join(import.meta.dirname, name), join(scripts, name)),
    ),
    writeFile(
      join(app, "fixture.test.contract"),
      'test "web case"\ntest "native case"\ntest "second web case"\n',
    ),
    writeFile(manifest, '{"web case": 9}\n'),
  ]);
  return {
    read: () => readFile(manifest, "utf8"),
    async importLogs(...logs) {
      const paths = await Promise.all(
        logs.map(async (content, index) => {
          const path = join(root, `job-${index}.log`);
          await writeFile(path, content);
          return path;
        }),
      );
      return spawnSync(
        process.execPath,
        [join(scripts, "app-test-times.mjs"), "--ci-log", ...paths],
        { encoding: "utf8" },
      );
    },
  };
}

const complete = job([
  [0, "Building the app"],
  [7, "web: app served at http://127.0.0.1:40000/"],
  [9, 'test "web case": ok'],
  [9, 'test "native case": skipped on web (on ios)'],
  [9, "1 passed, 0 failed, 1 skipped"],
  [12, "web: app served at http://127.0.0.1:40001/"],
  [15, 'test "second web case": ok'],
  [16, "1 passed, 0 failed"],
]);

test("imports each completed browser run, excluding build time and counting native skips", async (t) => {
  const scratch = await checkout(t);
  const run = await scratch.importLogs(complete);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await scratch.read()), {
    "web case": 2000,
    "native case": 1,
    "second web case": 3000,
  });
});

test("a partial, failed or duplicated browser log leaves the timings file untouched", async (t) => {
  const scratch = await checkout(t);
  const before = await scratch.read();
  for (const logs of [
    [complete.slice(0, complete.lastIndexOf("\n"))],
    [complete.replace('test "second web case": ok', 'test "second web case": FAIL')],
    [complete, complete],
  ]) {
    const run = await scratch.importLogs(...logs);
    assert.equal(run.status, 1);
    assert.equal(await scratch.read(), before);
  }
});

test("GitHub CLI prefixes and raw logs produce the same browser weights", async (t) => {
  const scratch = await checkout(t);
  const cli = complete
    .split("\n")
    .map((line) => `app-test (focused)\tRun pnpm app:test\t${line}`)
    .join("\n");
  const run = await scratch.importLogs(cli);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await scratch.read()), {
    "web case": 2000,
    "native case": 1,
    "second web case": 3000,
  });
});

test("a job failure after a browser child exits before readiness leaves the weights untouched", async (t) => {
  const scratch = await checkout(t);
  const before = await scratch.read();
  const failure = job([
    [18, "Building the app"],
    [19, "feature.test.contract: compile failed"],
    [20, "##[error]Process completed with exit code 1."],
  ]);
  const run = await scratch.importLogs(`${complete}\n${failure}`);
  assert.equal(run.status, 1);
  assert.equal(await scratch.read(), before);
});

test("interleaved browser workers keep their own clocks and totals", async (t) => {
  const scratch = await checkout(t);
  const log = job([
    [1, "[worker 1] web: app served"],
    [2, "[worker 7] web: app served"],
    [4, '[worker 1] test "web case": ok'],
    [5, "[worker 1] 1 passed, 0 failed"],
    [6, '[worker 7] test "second web case": ok'],
    [7, "[worker 7] 1 passed, 0 failed"],
  ]);
  const run = await scratch.importLogs(log);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await scratch.read()), { "web case": 3000, "second web case": 4000 });
  assert.equal((await scratch.importLogs(log.slice(0, log.lastIndexOf("\n")))).status, 1);
});
