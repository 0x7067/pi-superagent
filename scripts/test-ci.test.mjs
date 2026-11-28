import assert from "node:assert/strict";
import { test } from "node:test";
import { planVitest } from "./test-ci.mjs";

const diff = (...changes) =>
  changes
    .flat()
    .map((field) => field + "\0")
    .join("");

test("a PR's browser shard weights and documentation do not select Worker tests", () => {
  assert.deepEqual(planVitest(diff(["M", "app/test-times.json"], ["M", "docs/operations.md"])), {
    kind: "skip",
  });
});

test("documentation and browser weights do not widen a related Worker test selection", () => {
  assert.deepEqual(
    planVitest(
      diff(
        ["A", "src/feature.ts"],
        ["M", "test/feature.test.ts"],
        ["M", "docs/operations.md"],
        ["D", "docs/old-notes.md"],
        ["M", "app/test-times.json"],
      ),
    ),
    { kind: "related", paths: ["src/feature.ts", "test/feature.test.ts"] },
  );
});

test("uncertain changes, declarations and source deletions select the full Worker suite", () => {
  for (const changes of [
    "",
    "M\0src/feature.ts",
    "M\0",
    diff(["D", "src/old-feature.ts"], ["A", "src/new-feature.ts"], ["M", "README.md"]),
    diff(["M", "src/config.d.ts"]),
    diff(["M", "wrangler.jsonc"], ["M", "docs/operations.md"]),
  ]) {
    assert.deepEqual(planVitest(changes), { kind: "full" });
  }
});
