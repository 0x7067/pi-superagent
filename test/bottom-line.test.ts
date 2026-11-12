import { describe, expect, it } from "vitest";
import type { WorkItemSummary, WorkStatus } from "../src/protocol.ts";
import { bottomLine } from "../src/client/bottom-line.ts";

const items = (...statuses: WorkStatus[]): WorkItemSummary[] =>
  statuses.map((status, index) => ({
    id: String(index + 1),
    conversationId: index + 2,
    title: `Item ${index + 1}`,
    repo: "example-org/example-repo",
    status,
  }));

describe("bottomLine", () => {
  it("says nothing when nothing waits and nothing moves", () => {
    expect(bottomLine([], "connected")).toBeUndefined();
    expect(bottomLine(items("closed"), "connected")).toBeUndefined();
  });

  it("puts a lost connection before everything else", () => {
    expect(bottomLine(items("needs-human", "running"), "failed")).toBe(
      "Connection lost. This page may be out of date.",
    );
    expect(bottomLine([], "failed")).toBe("Connection lost. This page may be out of date.");
  });

  it("says one item waits, in the singular", () => {
    expect(bottomLine(items("needs-human"), "connected")).toBe("1 item waits for you.");
  });

  it("counts needs-human, failed, proposed and done as waiting", () => {
    expect(bottomLine(items("needs-human", "failed", "proposed", "done"), "connected")).toBe(
      "4 items wait for you.",
    );
  });

  it("adds what is in motion after what waits", () => {
    expect(bottomLine(items("failed", "running", "queued"), "connected")).toBe(
      "1 item waits for you. 2 in motion.",
    );
    expect(bottomLine(items("done", "failed", "running"), "connecting")).toBe(
      "2 items wait for you. 1 in motion.",
    );
  });

  it("says nothing waits while work is in motion", () => {
    expect(bottomLine(items("running", "queued", "closed"), "connected")).toBe(
      "Nothing waits for you. 2 in motion.",
    );
  });
});
