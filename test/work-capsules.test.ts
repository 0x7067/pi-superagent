import { describe, expect, it } from "vitest";
import {
  activePhraseOf,
  stepVerb,
  summarizeWorkCapsule,
  toolTarget,
} from "../src/client/work-capsules.ts";

describe("work capsules", () => {
  it("synthesizes human-readable summaries from completed tool groups", () => {
    expect(
      summarizeWorkCapsule([
        { name: "read", status: "completed", args: { path: "src/auth.ts" } },
        { name: "read", status: "completed", args: { path: "src/index.ts" } },
        { name: "read", status: "completed", args: { path: "test/auth.test.ts" } },
        { name: "edit", status: "completed", args: { path: "src/auth.ts" } },
        { name: "write", status: "completed", args: { path: "src/token.ts" } },
        {
          name: "bash",
          status: "completed",
          args: { command: "pnpm vitest run test/auth.test.ts" },
        },
      ]),
    ).toBe("Read 3 files, edited 2, ran tests");
  });

  it("appends failure count when a step fails", () => {
    expect(
      summarizeWorkCapsule([
        { name: "read", status: "completed", args: { path: "build.log" } },
        { name: "deploy", status: "failed", args: {} },
        { name: "lint", status: "missing", args: {} },
      ]),
    ).toBe("Read 1 file, ran checks, ran deploy (1 failed)");
  });

  it("shows a live morphing heartbeat while running or waiting", () => {
    expect(
      summarizeWorkCapsule([
        { name: "read", status: "completed", args: { path: "src/auth.ts" } },
        { name: "bash", status: "running", args: { command: "pnpm test" } },
        { name: "edit", status: "waiting", args: { path: "src/auth.ts" } },
      ]),
    ).toBe("Running tests… (step 2 of 3)");

    expect(
      summarizeWorkCapsule([{ name: "read", status: "running", args: { path: "src/auth.ts" } }]),
    ).toBe("Reading src/auth.ts…");
  });

  it("names the one step in flight, without the step count a capsule's label carries", () => {
    expect(
      activePhraseOf([
        { name: "read", status: "completed", args: { path: "src/auth.ts" } },
        { name: "bash", status: "running", args: { command: "make test" } },
        { name: "bash", status: "waiting", args: { command: "make lint" } },
      ]),
    ).toBe("Running make test\u2026");

    expect(
      activePhraseOf([
        { name: "read", status: "completed", args: { path: "src/auth.ts" } },
        { name: "edit", status: "waiting", args: { path: "src/auth.ts" } },
      ]),
    ).toBe("Editing src/auth.ts\u2026");

    // Nothing is in flight: a running turn with no named step says "Working on it" in the app's own words.
    expect(
      activePhraseOf([{ name: "read", status: "completed", args: { path: "src/auth.ts" } }]),
    ).toBe("");
    expect(activePhraseOf([])).toBe("");
  });

  it("formats step verbs and internal orchestration tools cleanly without raw snake_case", () => {
    expect(stepVerb("read", "completed", "src/auth.ts")).toBe("Read");
    expect(stepVerb("edit", "running", "src/auth.ts")).toBe("Editing");
    expect(stepVerb("bash", "completed", "pnpm vitest run")).toBe("Ran tests");
    expect(stepVerb("bash", "completed", "git status")).toBe("Ran");
    expect(stepVerb("subagent_message", "failed", "gone")).toBe("Messaged subagent");
    expect(
      summarizeWorkCapsule([{ name: "subagent_message", status: "failed", args: { id: "gone" } }]),
    ).toBe("Messaged subagent (1 failed)");
    expect(
      summarizeWorkCapsule([
        { name: "work_items", status: "completed", args: {} },
        { name: "nothing_to_report", status: "completed", args: {} },
      ]),
    ).toBe("Checked work items, completed quiet check");
    expect(toolTarget({ command: "pnpm lint\n--fix" })).toBe("pnpm lint");
  });
});
