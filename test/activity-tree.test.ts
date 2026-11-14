import type { TaskGraph } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { buildActivity, taskStatus } from "../src/client/activity-tree.ts";

const graph = {
  tasks: {
    "9": node(9, 1, { state: { status: "running", phase: "tick" } }),
    "1": node(1, 1, { conversations: [2], state: { status: "running", phase: "turn" } }),
    "2": node(2, 2, { owner: 1, background: true, state: { status: "pending", phase: "queued" } }),
    "3": node(3, 3, {
      owner: 1,
      conversations: [4],
      state: { status: "sleeping", phase: "backoff", until: 1_700_003_600_000 },
    }),
    "4": node(4, 4, {
      state: { status: "waiting", phase: "wait", on: [5, 6], policy: "failFast" },
    }),
    "5": node(5, 5, {
      owner: 4,
      abortRequested: true,
      blocked: "missing_task",
      state: { status: "completing", outcome: "failed" },
    }),
    "6": node(6, 6, {
      owner: 4,
      state: { status: "waiting", phase: "wait", on: [7], policy: "allSettled" },
    }),
    "7": node(7, 7, {
      owner: 6,
      blocked: "task_too_old",
      state: { status: "pending", phase: "s" },
    }),
    "8": node(8, 8, {
      owner: 6,
      blocked: "migration_failed",
      state: { status: "running", phase: "s" },
    }),
  },
} as unknown as TaskGraph;

function node(id: number, conversationId: number, fields: object) {
  return {
    id,
    kind: `kind-${id}`,
    conversationId,
    background: false,
    abortRequested: false,
    conversations: [],
    ...fields,
  };
}

const options = { locale: "en-US", timeZone: "UTC" };

describe("buildActivity", () => {
  it("is not loaded until the session sent a graph, and empty without tasks", () => {
    expect(buildActivity(undefined)).toMatchObject({ loaded: false, count: 0, rows: [] });
    expect(buildActivity({ tasks: {} })).toMatchObject({
      loaded: true,
      countLabel: "0 active tasks",
      rows: [],
    });
  });

  it("nests a task under its owner, else under the task that owns its conversation, by id", () => {
    const activity = buildActivity(graph, options);
    expect(activity.countLabel).toBe("9 active tasks");
    expect(activity.rows.map(({ id, depth }) => [id, depth])).toEqual([
      [1, 0],
      [2, 1],
      [3, 1],
      [4, 2],
      [5, 3],
      [6, 3],
      [7, 4],
      [8, 4],
      [9, 0],
    ]);
  });

  it("carries owners, flags, owned conversations and blocked reasons", () => {
    const rows = buildActivity(graph, options).rows;
    expect(rows[1]).toMatchObject({ owner: 1, background: true, aborting: false, blocked: "" });
    expect(rows[0]?.owns).toEqual([2]);
    expect(rows[4]).toMatchObject({
      aborting: true,
      blocked: "Blocked · no installed task definition",
    });
    expect(rows[6]?.blocked).toBe("Blocked · task definition too old");
    expect(rows[7]?.blocked).toBe("Blocked · task migration failed");
  });

  it("counts one task in the singular and keeps a self-owning task as a root", () => {
    const own = {
      tasks: { "1": node(1, 1, { conversations: [1], state: { status: "running", phase: "x" } }) },
    };
    const activity = buildActivity(own as unknown as TaskGraph);
    expect(activity.countLabel).toBe("1 active task");
    expect(activity.rows.map(({ depth }) => depth)).toEqual([0]);
  });
});

describe("taskStatus", () => {
  it("tells a wake-up time in the offset a runtime gives", () => {
    const sleeping = (graph.tasks as unknown as Record<string, never>)["3"]!;
    expect(taskStatus(sleeping, { locale: "en-US", utcOffset: -180 })).toBe(
      "Sleeping until 11/14/2023, 8:13:20 PM · backoff",
    );
  });

  it("tells every state", () => {
    const status = (id: string) =>
      taskStatus((graph.tasks as unknown as Record<string, never>)[id]!, options);
    expect(status("9")).toBe("Running · tick");
    expect(status("2")).toBe("Pending · queued");
    expect(status("3")).toBe("Sleeping until 11/14/2023, 11:13:20 PM · backoff");
    expect(status("4")).toBe("Waiting for #5, #6 · fail fast");
    expect(status("6")).toBe("Waiting for #7 · all settled");
    expect(status("5")).toBe("Finishing · failed");
  });
});
