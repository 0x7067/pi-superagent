// Activity: the session's live tasks and its scheduled instructions (routines), as the Activity sheet shows them.
// Activity: s-activity holds eight live tasks in session.snapshot (a subagent's run tagged with the conversation it
// works for, a stuck one, plumbing), the four bots they work in and two scheduled instructions. POST /test/activity {"tasks": "none"} sends session.activity with no task ("graph"
// sends the graph again). POST /test/scheduled {"scheduled": "none"} sends session.scheduled with none ("two" sends
// both again). Its recurring instruction carries its routine's two last runs, one succeeded and one failed;
// schedule.pause and schedule.resume mark or unmark a row as the Worker does.
//   GET  /test/cancelled/<id>               200 only when the last schedule.cancel names that instruction.
// s-busy holds six pieces of work live at once, for a sheet watched while the session updates: POST /test/activity
// {"tasks": "busy", "step": n} sends step n of busyGraph (2 changes only what no row shows, 3 what one row says, 4
// puts a working row to sleep, 5 starts a second background subagent).
import { json, send, sockets, type Command, type Feature, type Socket } from "../core.ts";

/** Two scheduled instructions: one that recurs and one that happens once. */
const scheduledTwo = (): unknown[] => [
  {
    id: "sch1",
    title: "Dependency check",
    // A routine on chosen days: Wednesday 15 November 2023, 08:00 in Lisbon, and Monday to Friday at that time.
    nextAt: 1_700_035_200_000,
    every: "weekday",
    days: ["mon", "tue", "wed", "thu", "fri"],
    time: "08:00",
    // Lisbon, under its alias: a Worker and a host may spell one zone two ways, and the app compares this host's spelling.
    timezone: "Portugal",
    // Its third occurrence: the routine keeps the first one's id, and its last two runs under it.
    routine: "sch-1",
    runs: testedRoutines.has("sch-1")
      ? [{ id: "sch-test", outcome: "succeeded", at: 1_700_050_000_000 }, ...routineRuns()]
      : routineRuns(),
    // Research's routine, in its whole words.
    conversationId: 40,
    instruction: "Dependency check\nRun pnpm outdated and list what has a security fix.",
  },
  {
    id: "sch2",
    title: "Water the plants",
    nextAt: 1_700_100_000_000,
    routine: "sch2",
    conversationId: 1,
    instruction: "Water the plants",
  },
];

/** The instructions a person cancelled in this test, as the Worker would drop them from the list. */
const scheduledCancelled = new Set<string>();
/** The instructions a person paused in this test, as the Worker marks them in the list. */
const scheduledPaused = new Set<string>();
const testedRoutines = new Set<string>();
const scheduledLeft = (): unknown[] =>
  scheduledTwo()
    .filter((each) => !scheduledCancelled.has((each as { id: string }).id))
    .map((each) =>
      scheduledPaused.has((each as { id: string }).id) ? { ...each, paused: true } : each,
    );
let lastCancelled = "";

/** The last runs of s-activity's routine, newest first: one that succeeded and one that failed, saying why. */
const routineRuns = (): unknown[] => [
  { id: "sch0", at: 1_699_999_000_000, outcome: "succeeded" },
  {
    id: "sch-1",
    at: 1_699_912_600_000,
    outcome: "failed",
    reason: "400 The request was invalid",
  },
];

export const task = (
  id: number,
  kind: string,
  conversationId: number,
  fields: object,
): unknown => ({
  id,
  kind,
  conversationId,
  background: true,
  abortRequested: false,
  conversations: [],
  ...fields,
});
/**
 * Eight live tasks, as the server sends them: a subagent's run is filed under the main conversation and tagged with
 * the one it works for (`subject`). Main chat thinks; bot 5 runs a tool; a subagent (6) thinks; the models of bots 7
 * and 9 sleep before trying again; bot 8's turn was started by a newer version, so it is stuck.
 * The anchor and the scheduled delivery are plumbing.
 */
const activityGraph = (): unknown => ({
  tasks: Object.fromEntries(
    [
      task(1, "pi.generation", 1, {
        background: false,
        state: { status: "running", phase: "turn" },
      }),
      task(2, "app.subagent-anchor", 1, {
        conversations: [6],
        state: { status: "running", phase: "done" },
      }),
      task(4, "pi.tool", 5, { state: { status: "running", phase: "call" } }),
      task(5, "app.subagent-run", 1, {
        subject: 6,
        label: "search the docs",
        state: { status: "running", phase: "deliver" },
      }),
      task(6, "pi.generation", 6, { state: { status: "running", phase: "turn" } }),
      task(7, "pi.generation", 7, {
        state: { status: "sleeping", phase: "retry", until: 1_700_003_600_000 },
      }),
      task(8, "pi.generation", 8, {
        blocked: "task_too_old",
        state: { status: "pending", phase: "turn" },
      }),
      task(11, "pi.generation", 9, {
        state: { status: "sleeping", phase: "retry", until: 1_700_003_900_000 },
      }),
      task(9, "app.deliver-scheduled-instruction", 1, {
        state: { status: "sleeping", phase: "mark", until: 1_700_090_000_000 },
      }),
    ].map((each) => [String((each as { id: number }).id), each]),
  ),
});

/**
 * s-busy's six pieces of work, all live at once, as a busy session's graph changes between updates. Main chat thinks;
 * bot 5 runs a tool beside a subagent reading the docs; bot 8 runs a tool; the models of bots 7 and 9 sleep before
 * trying again. `step` says how far the session has got: 2 changes only fields no row shows, 3 changes what one row
 * says, 4 puts a working row to sleep, and 5 starts a second background subagent.
 */
const busyGraph = (step: number): unknown => {
  // Fields the sheet does not draw: only these change between steps 1 and 2.
  const tool = step === 2 ? "grep" : "call";
  const turn = step === 2 ? "step" : "turn";
  const retryLater = { status: "sleeping", phase: "retry", until: 1_700_003_600_000 };
  const retry = { status: "sleeping", phase: "retry", until: 1_700_003_900_000 };
  return {
    tasks: Object.fromEntries(
      [
        task(1, "pi.generation", 1, {
          background: false,
          state: { status: "running", phase: turn },
        }),
        // Bot 5 runs a tool, thinks at step 3, and at step 4 its model sleeps before trying again.
        step >= 4
          ? task(3, "pi.generation", 5, { state: retryLater })
          : step === 3
            ? task(3, "pi.generation", 5, { state: { status: "running", phase: turn } })
            : task(3, "pi.tool", 5, { state: { status: "running", phase: tool } }),
        // A subagent reads the docs for the main chat.
        task(4, "app.subagent-run", 1, {
          subject: 6,
          label: "search the docs",
          state: { status: "running", phase: "deliver" },
        }),
        task(5, "pi.generation", 6, { state: { status: "running", phase: turn } }),
        // Bot 7's model sleeps before trying again, and bot 8 runs a tool.
        task(6, "pi.generation", 7, { state: retryLater }),
        task(8, "pi.tool", 8, { state: { status: "running", phase: tool } }),
        // Bot 9's model sleeps before trying a failed request again.
        task(10, "pi.generation", 9, { state: retry }),
        // A second background subagent joins at step 5, so the foot of the sidebar says that two run.
        ...(step >= 5
          ? [
              task(11, "app.subagent-run", 1, {
                subject: 10,
                label: "read the tests",
                state: { status: "running", phase: "deliver" },
              }),
              task(12, "pi.generation", 10, { state: { status: "running", phase: turn } }),
            ]
          : []),
      ].map((each) => [String((each as { id: number }).id), each]),
    ),
  };
};

/** schedule.pause and schedule.resume. */
const pauseOrResume: Command = (socket, command, result) => {
  // As the Worker does: the paused document changes, and the session sends its list with the row marked or not.
  const id = String(command.scheduleId);
  if (command.type === "schedule.pause") scheduledPaused.add(id);
  else scheduledPaused.delete(id);
  send(socket, { ...result, ok: true });
  for (const each of sockets) send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
};

export const activity: Feature = {
  select() {
    scheduledCancelled.clear();
    scheduledPaused.clear();
    testedRoutines.clear();
    lastCancelled = "";
  },
  snapshot: (socket: Socket) => ({
    ...(socket.data.id === "s-shot"
      ? { activity: activityGraph(), scheduled: scheduledLeft() }
      : {}),
    ...(socket.data.id === "s-activity"
      ? { activity: activityGraph(), scheduled: scheduledLeft() }
      : {}),
    ...(socket.data.id === "s-busy" ? { activity: busyGraph(1), scheduled: scheduledTwo() } : {}),
    ...(socket.data.id === "s-details" ? { scheduled: scheduledLeft() } : {}),
  }),
  commands: {
    "schedule.test"(socket, command, result) {
      testedRoutines.add(String(command.scheduleId));
      send(socket, { ...result, ok: true });
      for (const each of sockets)
        send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
    },
    "schedule.cancel"(socket, command, result) {
      // As the Worker does: the instruction's delivery ends, and the session sends its list without it.
      lastCancelled = String(command.scheduleId);
      scheduledCancelled.add(lastCancelled);
      send(socket, { ...result, ok: true });
      for (const each of sockets)
        send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
    },
    "schedule.pause": pauseOrResume,
    "schedule.resume": pauseOrResume,
  },
  open: [
    (request, { url }) => {
      if (url.pathname === "/test/activity" && request.method === "POST") {
        return request.json().then((body: { tasks: "none" | "graph" | "busy"; step?: number }) => {
          const activity =
            body.tasks === "none"
              ? { tasks: {} }
              : body.tasks === "busy"
                ? busyGraph(body.step ?? 1)
                : activityGraph();
          for (const socket of sockets) send(socket, { type: "session.activity", activity });
          return json({ ok: true });
        });
      }
      return undefined;
    },
    (request, { url }) => {
      if (url.pathname === "/test/scheduled" && request.method === "POST") {
        return request.json().then((body: { scheduled: "none" | "two" }) => {
          const scheduled = body.scheduled === "none" ? [] : scheduledLeft();
          for (const socket of sockets) send(socket, { type: "session.scheduled", scheduled });
          return json({ ok: true });
        });
      }
      return undefined;
    },
    (request, { url }) => {
      const cancelledId = /^\/test\/cancelled\/([^/]+)$/.exec(url.pathname);
      if (cancelledId !== null && request.method === "GET") {
        const holds = lastCancelled === decodeURIComponent(cancelledId[1]!);
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
};
