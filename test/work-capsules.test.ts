import { describe, expect, it } from "vitest";
import {
  activePhraseOf,
  stepPlace,
  stepVerb,
  summarizeWorkCapsule,
  toolTarget,
} from "../src/client/work-capsules.ts";

describe("work capsules", () => {
  it("keeps a shortened tool target valid when its limit cuts through an emoji", () => {
    const prefix = "x".repeat(82);
    const target = toolTarget({ path: `${prefix}🙂more` });
    expect(target.isWellFormed()).toBe(true);
    expect(target).toBe(`${prefix}…`);
  });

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

  it("tells a denied call apart from the work done and from a failure", () => {
    const push = { name: "bash", status: "completed", args: { command: "git push" } } as const;
    const denied = {
      name: "bash",
      status: "denied",
      args: { command: "gh pr comment 12" },
    } as const;
    expect(summarizeWorkCapsule([push, denied])).toBe("Ran 1 command (1 denied)");
    expect(summarizeWorkCapsule([denied])).toBe("1 call denied");
    expect(stepVerb("bash", "denied", "gh pr comment 12")).toBe("Run");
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
        { name: "subagent_list", status: "completed", args: {} },
        { name: "nothing_to_report", status: "completed", args: {} },
      ]),
    ).toBe("Checked subagents, completed quiet check");
    expect(toolTarget({ command: "pnpm lint\n--fix" })).toBe("pnpm lint");
  });

  it("says where work ran when any of it ran on the person's laptop", () => {
    const laptop = {
      name: "laptop_bash",
      status: "completed" as const,
      args: { machine: "ada-mbp", command: "gh auth status" },
    };
    const cloud = { name: "bash", status: "completed" as const, args: { command: "git status" } };
    const read = {
      name: "laptop_read",
      status: "completed" as const,
      args: { machine: "ada-mbp", path: "~/notes.txt" },
    };
    expect(stepVerb(laptop.name, laptop.status, "gh auth status")).toBe("Ran");
    expect(stepVerb(read.name, read.status, "~/notes.txt")).toBe("Read");
    expect(stepVerb("laptop_write", "running", "~/a.txt")).toBe("Writing");
    expect(summarizeWorkCapsule([laptop, read])).toBe("Read 1 file, ran 1 command on ada-mbp");
    expect(summarizeWorkCapsule([laptop, cloud])).toBe(
      "Ran 2 commands on ada-mbp and the cloud computer",
    );
    expect(stepPlace(laptop, [laptop, cloud])).toBe("on ada-mbp");
    expect(stepPlace(cloud, [laptop, cloud])).toBe("on the cloud computer");
    // Work that ran only on the cloud computer says nothing of where: that is where everything runs.
    expect(stepPlace(cloud, [cloud])).toBe("");
    expect(summarizeWorkCapsule([cloud])).toBe("Ran 1 command");
    expect(activePhraseOf([{ ...laptop, status: "running" }])).toBe(
      "Running gh auth status on ada-mbp…",
    );
  });
});
