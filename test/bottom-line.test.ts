import { describe, expect, it } from "vitest";
import type { WorkItemSummary, WorkStatus } from "../src/protocol.ts";
import { bottomLine, bottomLineTone } from "../src/client/bottom-line.ts";

const item = (status: WorkStatus, id: string = status): WorkItemSummary => ({
  id: `${id}`,
  conversationId: 1,
  title: "Work",
  repo: "example-org/example-repo",
  status,
});

describe("bottom line", () => {
  it("says nothing when nothing waits and nothing moves", () => {
    expect(bottomLine([], "connected")).toBeUndefined();
    expect(bottomLine([item("closed")], "connected")).toBeUndefined();
    expect(bottomLine([], "connecting")).toBeUndefined();
  });

  it("counts the four statuses that wait for a person", () => {
    for (const status of ["needs-human", "failed", "proposed", "done"] as const) {
      expect(bottomLine([item(status)], "connected")).toBe("1 item waits for you.");
    }
    expect(
      bottomLine(
        [item("needs-human", "a"), item("failed", "b"), item("proposed", "c"), item("done", "d")],
        "connected",
      ),
    ).toBe("4 items wait for you.");
  });

  it("adds the work in motion to what waits", () => {
    expect(bottomLine([item("failed"), item("running"), item("queued")], "connected")).toBe(
      "1 item waits for you. 2 in motion.",
    );
    expect(
      bottomLine([item("done", "a"), item("proposed", "b"), item("running")], "connected"),
    ).toBe("2 items wait for you. 1 in motion.");
  });

  it("reports calm work in motion", () => {
    expect(bottomLine([item("running"), item("queued"), item("closed")], "connected")).toBe(
      "Nothing waits for you. 2 in motion.",
    );
  });

  it("leads with a lost connection, whatever the work", () => {
    expect(bottomLine([item("needs-human")], "failed")).toBe(
      "Connection lost. This page may be out of date.",
    );
    expect(bottomLine([], "failed")).toBe("Connection lost. This page may be out of date.");
  });

  it("applies the gold state only when something waits", () => {
    expect(bottomLineTone([item("needs-human")], "connected")).toBe("waiting");
    expect(bottomLineTone([item("done"), item("running")], "connecting")).toBe("waiting");
    expect(bottomLineTone([item("running"), item("queued")], "connected")).toBe("calm");
    expect(bottomLineTone([item("closed")], "connected")).toBe("calm");
    expect(bottomLineTone([], "connected")).toBe("calm");
    expect(bottomLineTone([item("failed")], "failed")).toBe("lost");
  });
});
