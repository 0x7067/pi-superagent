import { describe, expect, it } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  mayMoveWorkStatus,
  WORK_STATUSES,
  WORK_STATUS_MOVES,
  workStage,
  waitsForPerson,
  type WorkStatus,
} from "../src/protocol.ts";
import { moveWorkStatus, type WorkItem } from "../src/workitems.ts";

/** The machine as the flows describe it: every edge a write makes today, and no edge none makes. */
const EDGES: ReadonlyArray<readonly [WorkStatus, WorkStatus]> = [
  ["queued", "running"],
  ["queued", "needs-human"],
  ["queued", "closed"],
  ["running", "queued"],
  ["running", "done"],
  ["running", "needs-human"],
  ["running", "failed"],
  ["running", "closed"],
  ["done", "queued"],
  ["done", "needs-human"],
  ["done", "closed"],
  ["needs-human", "queued"],
  ["needs-human", "done"],
  ["needs-human", "closed"],
  ["failed", "queued"],
  ["failed", "closed"],
  ["closed", "queued"],
];

/** An item as small as the machine reads it: everything but the status is beside the point here. */
const anItem = (status: WorkStatus): WorkItem => ({
  id: "c1",
  title: "A test item",
  repo: "owner/name",
  baseBranch: "main",
  branch: "superagent/c1",
  conversationId: 2 as ConversationId,
  sandboxId: "sandbox-1",
  sandbox: "nimbus",
  status,
  prepared: false,
  handled: [],
  pending: [],
});

describe("the work item status machine", () => {
  it("declares a move table for every status", () => {
    expect(Object.keys(WORK_STATUS_MOVES).sort()).toEqual([...WORK_STATUSES].sort());
  });

  it("allows exactly the moves the flows make", () => {
    const table = WORK_STATUSES.flatMap((from) =>
      WORK_STATUS_MOVES[from].map((to) => `${from}->${to}`),
    ).sort();
    expect(table).toEqual(EDGES.map(([from, to]) => `${from}->${to}`).sort());
    for (const [from, to] of EDGES) expect(mayMoveWorkStatus(from, to)).toBe(true);
  });

  it("moves along an edge, and refuses one outside the machine", () => {
    const item = anItem("queued");
    moveWorkStatus(item, "running", "test");
    expect(item.status).toBe("running");
    moveWorkStatus(item, "running", "test"); // re-asserting where it stands is not a move
    expect(item.status).toBe("running");
    const resting = anItem("done");
    moveWorkStatus(resting, "needs-human", "test");
    expect(resting.status).toBe("needs-human");
    expect(() => moveWorkStatus(resting, "failed", "test")).toThrow(
      "test cannot move a work item from needs-human to failed",
    );
    expect(resting.status).toBe("needs-human");
  });

  it("shows every status in the app as a stage that says whether a person waits", () => {
    for (const status of WORK_STATUSES) {
      expect(workStage({ status })).toBeDefined();
      expect(typeof waitsForPerson(workStage({ status }))).toBe("boolean");
    }
    expect(waitsForPerson(workStage({ status: "needs-human" }))).toBe(true);
    expect(waitsForPerson(workStage({ status: "done", prReady: true }))).toBe(true);
    expect(waitsForPerson(workStage({ status: "running" }))).toBe(false);
  });
});
