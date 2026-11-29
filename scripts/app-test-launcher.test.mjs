import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { appDir, appTests, writeTestSelection } from "./app-tests.mjs";

const launcher = resolve(import.meta.dirname, "exact-build.mjs");

test("named browser cases reject incomplete, unknown and mixed selections before starting Exact", () => {
  const selections = [
    { args: ["--case"], error: /repeat --case/ },
    {
      args: ["--case", "a test title reserved for the missing-case check"],
      error: /no browser case/,
    },
    { args: ["--case", "some case", "--shard", "1/3"], error: /repeat --case/ },
    { args: ["--case", "some case", "details.test.contract"], error: /repeat --case/ },
  ];

  for (const { args, error } of selections) {
    const result = spawnSync(process.execPath, [launcher, "test", ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

test("selections of the same case own separate files and can both read normal fixtures", (t) => {
  const cases = appTests().filter(({ text }) =>
    text.includes('pick "attach" "fixtures/photo.png"'),
  );
  assert.ok(cases.length > 0);
  const first = writeTestSelection("cases", cases.slice(0, 1));
  t.after(first.remove);
  const second = writeTestSelection("cases", cases.slice(0, 1));
  t.after(second.remove);
  const firstFile = resolve(appDir, first.file);
  const secondFile = resolve(appDir, second.file);
  assert.notEqual(firstFile, secondFile);
  const photo = readFileSync(resolve(appDir, "fixtures/photo.png"));
  for (const file of [firstFile, secondFile]) {
    assert.match(readFileSync(file, "utf8"), /pick "attach" "fixtures\/photo\.png"/);
    assert.deepEqual(readFileSync(resolve(dirname(file), "fixtures/photo.png")), photo);
  }
  first.remove();
  assert.equal(existsSync(firstFile), false);
  assert.equal(existsSync(secondFile), true);
});
