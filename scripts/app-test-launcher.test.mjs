import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";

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
