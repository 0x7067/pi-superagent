// Many bots: s-many holds a workspace of thirty bots, Main among them, in every state a bot's row and chip can show, as
// the conversation-first switcher ranks them. Its bots use the fixture's chat commands:
//   1  Main               running ("Thinking"), with a subagent (31, "search the docs") running for it
//   2  Release notes      waiting on a draft, "Post in #releases" (task 25, the oldest wait despite the higher task id)
//   3  Triage inbox       waiting on a question, "Close 4 stale issues?" (task 23)
//   4  Fix login redirect stuck (its turn was started by a newer version); said "Tests failed on auth/callback"
//   5  Flaky checkout test stuck (its kind of task is gone); said "Timed out after 20 min"
//   6  Rate limit         running a tool; said "Adding the limit"
//   7  Tidy the docs, 8 Tech news brief, 9 Weekly digest: routines (daily 9:00, weekdays 8:00, Mondays 8:00, UTC)
//   10 Design review      a group of 7 and 11, pinned first; 14 Onboarding emails pinned second
//   11 Bump the dependencies, 12 Changelog, 13 Release checklist: each says a new line 400 ms after the socket connects
//      (once per workspace), which is a result the person has not opened yet
//   15 to 28              idle bots, each with a line; 29 Old experiment and 30 Archived scraper are archived
// approval.decide answers its two calls as the Worker does: the call leaves the graph.
//   POST /test/said {"id": n, "said": "…"}  the bot of conversation n says a new line, in whichever scenario is open
//   ?workspace=<id>                         send it in a named workspace. An s-many bot keeps it for later snapshots.
import { conversationState } from "../conversation-state.ts";
import { json, mode, sayInRow, workspaceSockets, type Feature } from "../core.ts";
import { task } from "./activity.ts";
import { MANY_SCENARIO } from "./many-bots.ts";

/** The new lines bots 11 to 13 say once the app is connected: results the person has not opened yet. */
const NEW_LINES: Readonly<Record<number, string>> = {
  11: "Opened PR #41, 12 packages updated",
  12: "Changelog for 2.4 drafted",
  13: "All 9 checks done",
};

/** The scenario's timed lines run once per workspace, and stop when that workspace is deleted. */
const updates = new Map<string, ReturnType<typeof setTimeout> | undefined>();

function stopUpdates(workspace: string): void {
  clearTimeout(updates.get(workspace));
  updates.delete(workspace);
}

function say(workspace: string, scenario: string, id: number, said: string): void {
  const bot = conversationState(workspace, scenario).personChats.find((chat) => chat.id === id);
  if (bot !== undefined) bot.said = said;
  const [socket] = workspaceSockets(workspace, scenario);
  if (socket !== undefined) sayInRow(socket, id, said);
}

const GATE = {
  status: "sleeping",
  phase: "call",
  signals: [{ signal: "app.approval", key: "decision" }],
};

/**
 * The live tasks: Main thinks while a subagent reads the docs for it, Rate limit runs a tool, Fix login redirect and
 * Flaky checkout test are stuck, and Release notes and Triage inbox each wait on a call parked at the gate.
 */
export const manyActivity = (decided: ReadonlySet<number>): unknown => ({
  tasks: Object.fromEntries(
    [
      task(1, "pi.generation", 1, {
        background: false,
        state: { status: "running", phase: "turn" },
      }),
      task(2, "app.subagent-run", 1, {
        subject: 31,
        label: "search the docs",
        state: { status: "running", phase: "deliver" },
      }),
      task(3, "pi.generation", 31, { state: { status: "running", phase: "turn" } }),
      task(4, "pi.tool", 6, { state: { status: "running", phase: "call" } }),
      task(5, "pi.generation", 4, {
        blocked: "task_too_old",
        state: { status: "pending", phase: "turn" },
      }),
      task(6, "pi.generation", 5, {
        blocked: "missing_task",
        state: { status: "pending", phase: "turn" },
      }),
      ...(decided.has(25)
        ? []
        : [
            task(20, "pi.generation", 2, {
              state: { status: "waiting", phase: "tools", on: [25], policy: "allSettled" },
            }),
            task(25, "pi.tool", 2, {
              owner: 20,
              state: GATE,
              approval: {
                askedAt: 1_699_994_400_000,
                kind: "message",
                action: "post_message",
                target: "#releases",
                title: "Post in #releases",
                inputs: [{ label: "Channel", value: "#releases" }],
                body: {
                  field: "text",
                  label: "Message",
                  text: "Version 2.4 is out: faster deploys.",
                },
                tool: "post_message",
                offerAlways: true,
              },
            }),
          ]),
      ...(decided.has(23)
        ? []
        : [
            task(22, "pi.generation", 3, {
              state: { status: "waiting", phase: "tools", on: [23], policy: "allSettled" },
            }),
            task(23, "pi.tool", 3, {
              owner: 22,
              state: GATE,
              approval: {
                askedAt: 1_699_996_800_000,
                kind: "question",
                action: "ask",
                title: "Close 4 stale issues?",
                inputs: [],
                body: { field: "answer", label: "Your answer", text: "" },
                tool: "ask",
                offerAlways: false,
              },
            }),
          ]),
    ].map((each) => [String((each as { id: number }).id), each]),
  ),
});

/** The routines of Tidy the docs, Tech news brief and Weekly digest, next after the fixture's clock (14 Nov 2023). */
const scheduled = (): unknown[] => [
  {
    id: "many-tidy",
    title: "Tidy the docs",
    // Wednesday 15 November 2023, 09:00 UTC, and every day.
    nextAt: 1_700_038_800_000,
    every: "day",
    routine: "many-tidy",
    conversationId: 7,
    instruction: "Tidy the docs every morning.",
  },
  {
    id: "many-brief",
    title: "Tech news brief",
    // Wednesday 15 November 2023, 08:00 UTC, Monday to Friday.
    nextAt: 1_700_035_200_000,
    every: "weekday",
    days: ["mon", "tue", "wed", "thu", "fri"],
    time: "08:00",
    timezone: "UTC",
    routine: "many-brief",
    conversationId: 8,
    instruction: "Send me a short tech news brief.",
  },
  {
    id: "many-digest",
    title: "Weekly digest",
    // Monday 20 November 2023, 08:00 UTC, each Monday.
    nextAt: 1_700_467_200_000,
    every: "weekday",
    days: ["mon"],
    time: "08:00",
    timezone: "UTC",
    routine: "many-digest",
    conversationId: 9,
    instruction: "Write the weekly digest.",
  },
];

export const many: Feature = {
  select() {
    for (const workspace of updates.keys()) stopUpdates(workspace);
  },
  workspaceDeleted: stopUpdates,
  snapshot: (socket) => (socket.data.id === MANY_SCENARIO ? { scheduled: scheduled() } : {}),
  connected(socket) {
    const { id, workspace } = socket.data;
    if (id !== MANY_SCENARIO || updates.has(workspace)) return;
    // Three bots finish while the app is open: each says a line the person has not read yet.
    updates.set(
      workspace,
      setTimeout(() => {
        updates.set(workspace, undefined);
        for (const [id, said] of Object.entries(NEW_LINES))
          say(workspace, MANY_SCENARIO, Number(id), said);
      }, 400),
    );
  },
  open: [
    (request, { url }) => {
      if (url.pathname !== "/test/said" || request.method !== "POST") return undefined;
      return request.json().then((body: { id: number; said: string }) => {
        say(url.searchParams.get("workspace") ?? "", mode.scenario, body.id, body.said);
        return json({ ok: true });
      });
    },
  ],
};
