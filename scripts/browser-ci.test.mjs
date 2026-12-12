import assert from "node:assert/strict";
import { test } from "node:test";
import { covered, plan } from "./browser-ci.mjs";
import { shardTests } from "./app-tests.mjs";

test("large focused selections split without adding unrelated cases or dropping smoke tests", () => {
  const cases = Array.from({ length: 100 }, (_, i) => ({
    name: String(i),
    file: i < 30 ? "home.test.contract" : i === 30 ? "entry.test.contract" : "other.test.contract",
  }));
  const shards = plan("app/home.test.contract app/entry.test.contract", cases);
  assert.deepEqual(shards, [1, 2, 3]);
  const selected = cases.slice(0, 31);
  const actual = shards.flatMap((index) => shardTests(selected, index, shards.length));
  assert.equal(actual.length, selected.length);
  assert.deepEqual(new Set(actual), new Set(selected));
  assert.deepEqual(plan("false", cases), []);
  assert.deepEqual(plan("app/entry.test.contract", cases), [1]);
  assert.deepEqual(plan("true", cases), [1, 2, 3, 4, 5, 6]);
});

test("only a complete green full run for this tree counts", () => {
  const jobs = [1, 2, 3, 4, 5, 6].map((i) => ({
    name: `app-test (${i}/6) full abc`,
    conclusion: "success",
  }));
  assert.ok(covered(jobs, "abc"));
  assert.ok(!covered(jobs, "def"));
  assert.ok(!covered(jobs.slice(1), "abc"));
  assert.ok(!covered([...jobs.slice(1), jobs[1]], "abc"));
  assert.ok(
    !covered(
      jobs.map((j) => ({ ...j, name: j.name.replace("full abc", "focused") })),
      "abc",
    ),
  );
  jobs[2].conclusion = "skipped";
  assert.ok(!covered(jobs, "abc"));
});
