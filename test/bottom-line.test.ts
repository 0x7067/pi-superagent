import { describe, expect, it } from "vitest";
import type { WorkItemSummary, WorkStatus } from "../src/protocol.ts";
import { bottomLine, bottomLineTone } from "../src/client/bottom-line.ts";

const items = (...statuses: WorkStatus[]): WorkItemSummary[] =>
  statuses.map((status, index) => ({
    id: String(index),
    conversationId: index + 2,
    title: `Item ${index}`,
    repo: "example-org/example-repo",
    status,
  }));

describe("bottom line", () => {
  it("says the connection is lost before anything else", () => {
    expect(bottomLine(items("needs-human", "running"), "failed")).toBe(
      "Connection lost. This page may be out of date.",
    );
    expect(bottomLine([], "failed")).toBe("Connection lost. This page may be out of date.");
  });

  it("counts one waiting item in the singular", () => {
    expect(bottomLine(items("needs-human"), "connected")).toBe("1 item waits for you.");
  });

  it("counts several waiting items in the plural", () => {
    expect(bottomLine(items("failed", "proposed", "done"), "connected")).toBe(
      "3 items wait for you.",
    );
  });

  it("adds what is in motion after what waits", () => {
    expect(bottomLine(items("done", "running", "queued"), "connected")).toBe(
      "1 item waits for you. 2 in motion.",
    );
  });

  it("says nothing waits when only motion is left", () => {
    expect(bottomLine(items("running", "closed"), "connected")).toBe(
      "Nothing waits for you. 1 in motion.",
    );
  });

  it("renders nothing when all is quiet", () => {
    expect(bottomLine([], "connected")).toBeUndefined();
    expect(bottomLine(items("closed"), "connecting")).toBeUndefined();
  });

  it("turns gold only when something waits", () => {
    for (const status of ["needs-human", "failed", "proposed", "done"] as const) {
      expect(bottomLineTone(items(status), "connected")).toBe("waiting");
    }
    for (const status of ["running", "queued", "closed"] as const) {
      expect(bottomLineTone(items(status), "connected")).toBe("calm");
    }
    expect(bottomLineTone([], "connecting")).toBe("calm");
    expect(bottomLineTone(items("needs-human"), "failed")).toBe("lost");
  });
});
