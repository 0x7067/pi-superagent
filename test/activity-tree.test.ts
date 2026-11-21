import { describe, expect, it } from "vitest";
import { buildActivity } from "../src/client/activity-tree.ts";
import { type ActivityGraph, ROOT_CONVERSATION_ID, TASK_KIND } from "../src/protocol.ts";

const task = (id: number, kind: string, conversationId: number, fields: object = {}) => ({
  id,
  kind,
  conversationId,
  background: true,
  abortRequested: false,
  conversations: [],
  state: { status: "running", phase: "go" },
  ...fields,
});

const graph = (...tasks: ReturnType<typeof task>[]): ActivityGraph =>
  ({
    tasks: Object.fromEntries(tasks.map((each) => [String(each.id), each])),
  }) as unknown as ActivityGraph;

const ROOT = ROOT_CONVERSATION_ID;

describe("the Activity tab's pieces of work", () => {
  it("is not loaded until the session sends its tasks, and is empty with none", () => {
    expect(buildActivity(undefined)).toEqual({ loaded: false, units: [] });
    expect(buildActivity(graph())).toEqual({ loaded: true, units: [] });
  });

  it("groups a work item's run under its own conversation, told by the step that runs now", () => {
    const activity = buildActivity(
      graph(
        task(1, TASK_KIND.anchor, ROOT, { conversations: [5] }),
        task(2, TASK_KIND.workItemRun, ROOT, {
          subject: 5,
          state: { status: "running", phase: "run" },
        }),
        task(3, "pi.generation", 5),
        task(4, "pi.tool", 5, { owner: 3 }),
      ),
    );
    expect(activity.units).toEqual([
      {
        conversationId: 5,
        role: "work",
        label: "",
        section: "working",
        doing: "Running a tool",
        wakeAt: 0,
      },
    ]);
  });

  it("tells a work item asleep between looks at its checks, with when it looks next", () => {
    const activity = buildActivity(
      graph(
        task(2, TASK_KIND.workItemRun, ROOT, {
          subject: 5,
          state: { status: "sleeping", phase: "checks", until: 1_700_000_000_000 },
        }),
      ),
    );
    expect(activity.units).toEqual([
      {
        conversationId: 5,
        role: "work",
        label: "",
        section: "waiting",
        doing: "Waiting for checks",
        wakeAt: 1_700_000_000_000,
      },
    ]);
  });

  it("names each phase of a work item's run in words", () => {
    const doing = (phase: string, status = "running") =>
      buildActivity(
        graph(
          task(2, TASK_KIND.workItemRun, ROOT, {
            subject: 5,
            state: status === "sleeping" ? { status, phase, until: 1 } : { status, phase },
          }),
        ),
      ).units[0]!.doing;
    expect(
      ["ack", "prepare", "publish", "evidence", "checks", "reply", "report"].map((p) => doing(p)),
    ).toEqual([
      "Starting",
      "Preparing the sandbox",
      "Opening the pull request",
      "Attaching the evidence",
      "Waiting for checks",
      "Replying",
      "Reporting back",
    ]);
    expect(doing("reply", "sleeping")).toBe("Retrying the reply");
    expect(doing("go", "pending")).toBe("Queued");
  });

  it("puts what cannot go on first, saying why, though other work runs", () => {
    const activity = buildActivity(
      graph(
        task(1, "pi.generation", ROOT),
        task(2, TASK_KIND.workItemRun, ROOT, { subject: 5, blocked: "task_too_old" }),
        task(3, TASK_KIND.scheduledDelivery, ROOT, {
          blocked: "missing_task",
          state: { status: "sleeping", phase: "wait", until: 9 },
        }),
      ),
    );
    expect(
      activity.units.map(({ conversationId, section, doing }) => [conversationId, section, doing]),
    ).toEqual([
      [ROOT, "stuck", "Stopped: the running version no longer has this kind of task"],
      [5, "stuck", "Stopped: started by a newer version than the one running"],
    ]);
  });

  it("leaves out plumbing: anchors, held progress and scheduled instructions asleep until due", () => {
    const activity = buildActivity(
      graph(
        task(1, TASK_KIND.anchor, ROOT, { conversations: [6] }),
        task(2, TASK_KIND.subagentFlush, ROOT, {
          subject: 6,
          state: { status: "sleeping", phase: "take", until: 9 },
        }),
        task(3, TASK_KIND.scheduledDelivery, ROOT, {
          state: { status: "sleeping", phase: "mark", until: 9 },
        }),
      ),
    );
    expect(activity.units).toEqual([]);
  });

  it("tells a subagent, the triage and the main chat apart, working before waiting", () => {
    const activity = buildActivity(
      graph(
        task(1, TASK_KIND.subagentRun, ROOT, {
          subject: 6,
          label: "writer",
          state: { status: "waiting", phase: "report", on: [4], policy: "allSettled" },
        }),
        task(4, "pi.generation", 6, { state: { status: "pending", phase: "queued" } }),
        task(2, TASK_KIND.triage, ROOT, { subject: 3, state: { status: "running", phase: "ask" } }),
        task(5, "pi.compaction", ROOT),
      ),
    );
    expect(activity.units).toEqual([
      {
        conversationId: ROOT,
        role: "chat",
        label: "",
        section: "working",
        doing: "Compacting the conversation",
        wakeAt: 0,
      },
      {
        conversationId: 3,
        role: "triage",
        label: "",
        section: "working",
        doing: "Reading the request",
        wakeAt: 0,
      },
      {
        conversationId: 6,
        role: "subagent",
        label: "writer",
        section: "waiting",
        doing: "Queued",
        wakeAt: 0,
      },
    ]);
  });

  it("leaves a worker whose model sleeps before trying again waiting, with when it tries, though its run awaits it", () => {
    const activity = buildActivity(
      graph(
        task(2, TASK_KIND.workItemRun, ROOT, {
          subject: 5,
          state: { status: "running", phase: "run" },
        }),
        task(3, "pi.generation", 5, {
          state: { status: "sleeping", phase: "retry", until: 1_700_000_000_000 },
        }),
      ),
    );
    expect(activity.units).toEqual([
      {
        conversationId: 5,
        role: "work",
        label: "",
        section: "waiting",
        doing: "Waiting to try again",
        wakeAt: 1_700_000_000_000,
      },
    ]);
    // A chat whose model sleeps says the same.
    expect(
      buildActivity(
        graph(
          task(4, "pi.generation", ROOT, {
            state: { status: "sleeping", phase: "retry", until: 7 },
          }),
        ),
      ).units[0],
    ).toMatchObject({ section: "waiting", doing: "Waiting to try again", wakeAt: 7 });
  });

  it("says a call parked at the approvals gate waits for a person's OK, with no time to wake", () => {
    const activity = buildActivity(
      graph(
        task(3, "pi.generation", ROOT, {
          state: { status: "waiting", phase: "tools", on: [4], policy: "allSettled" },
        }),
        task(4, "pi.tool", ROOT, {
          owner: 3,
          state: {
            status: "sleeping",
            phase: "call",
            signals: [{ signal: "app.approval", key: "decision" }],
          },
          approval: { kind: "message", action: "gh pr comment", title: "Comment", inputs: [] },
        }),
      ),
    );
    expect(activity.units).toEqual([
      expect.objectContaining({ section: "waiting", doing: "Waiting for your OK", wakeAt: 0 }),
    ]);
  });

  it("says a task that was asked to stop is stopping", () => {
    const activity = buildActivity(graph(task(3, "pi.generation", ROOT, { abortRequested: true })));
    expect(activity.units[0]!.doing).toBe("Stopping");
  });
});
