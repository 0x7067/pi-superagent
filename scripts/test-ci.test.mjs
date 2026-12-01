import assert from "node:assert/strict";
import { basename } from "node:path";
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

test("Exact contracts, app sources and fixture sources have their own test job", () => {
  assert.deepEqual(
    planVitest(
      diff(
        ["M", "app/app.contract"],
        ["A", "app/approval-scope.test.contract"],
        ["M", "app/app.forma"],
        ["M", "app/app.ts"],
        ["A", "app/session.ts"],
        ["D", "app/data/old-source.ts"],
        ["M", "app/screens/approval.contract"],
        ["M", "app/server/workspace-replies.ts"],
        ["M", "app/server/features/approvals.ts"],
        ["M", "scripts/size-limits.json"],
      ),
    ),
    { kind: "skip" },
  );
});

test("an App change preserves Worker tests for changed shared sources", () => {
  assert.deepEqual(
    planVitest(diff(["M", "app/screens/approval.contract"], ["M", "src/protocol.ts"])),
    { kind: "related", paths: ["src/protocol.ts"] },
  );
});

test("uncertain changes, declarations and source deletions select the full Worker suite", () => {
  for (const changes of [
    "",
    "M\0src/feature.ts",
    "M\0",
    diff(["D", "src/old-feature.ts"], ["A", "src/new-feature.ts"], ["M", "README.md"]),
    diff(["M", "src/config.d.ts"]),
    diff(["M", "app/package.json"]),
    diff(["M", "app/app.json"]),
    diff(["T", "app/app.ts"]),
    diff(["M", "wrangler.jsonc"], ["M", "docs/operations.md"]),
  ]) {
    assert.deepEqual(planVitest(changes), { kind: "full" });
  }
});

for (const [source, suites] of [
  ["src/session.ts", ["conversation-lifecycle", "retired-instances", "schedule", "subagents"]],
  ["src/session-index.ts", ["retired-instances", "templates"]],
]) {
  test(`${source} selects the integration suites that call its Durable Object binding`, async () => {
    const { createVitest } = await import("vitest/node");
    const vitest = await createVitest({ watch: false, related: [source] });
    try {
      const specs = await vitest.getRelevantTestSpecifications();
      const selected = new Set(specs.map(({ moduleId }) => basename(moduleId, ".test.ts")));
      assert.deepEqual(
        suites.filter((suite) => !selected.has(suite)),
        [],
      );
      assert.ok(!selected.has("base64"), "an unrelated unit suite stays out of the selection");
    } finally {
      await vitest.close();
    }
  });
}
