// Many bots: s-many holds a workspace of thirty bots, Main among them, in every state a bot's row and chip can show, as
// the conversation-first switcher ranks them. Its bots are chats of the person's own, managed here as the Worker's chat
// document would (pin, archive, rename, picture, label, delete):
//   1  Main               running ("Thinking"), with a subagent (31, "search the docs") running for it
//   2  Release notes      waiting on a draft, "Post in #releases" (task 21, the oldest wait)
//   3  Triage inbox       waiting on a question, "Close 4 stale issues?" (task 23)
//   4  Fix login redirect stuck (its turn was started by a newer version); said "Tests failed on auth/callback"
//   5  Flaky checkout test stuck (its kind of task is gone); said "Timed out after 20 min"
//   6  Rate limit         running a tool; said "Adding the limit"
//   7  Tidy the docs, 8 Tech news brief, 9 Weekly digest: routines (daily 9:00, weekdays 8:00, Mondays 8:00, UTC)
//   10 Design review      a group of 7 and 11, pinned first; 14 Onboarding emails pinned second
//   11 Bump the dependencies, 12 Changelog, 13 Release checklist: each says a new line 400 ms after the socket connects
//      (once per scenario), which is a result the person has not opened yet
//   15 to 28              idle bots, each with a line; 29 Old experiment and 30 Archived scraper are archived
// approval.decide answers its two calls as the Worker does: the call leaves the graph.
//   POST /test/said {"id": n, "said": "…"}  the bot of conversation n says a new line, in whichever scenario is open
//                                           (an s-many bot keeps it, so a later snapshot carries it too).
import {
  json,
  mode,
  send,
  sayInRow,
  sessionOf,
  sockets,
  type Feature,
  type FixtureCommand,
  type FixtureReceipt,
  type Socket,
} from "../core.ts";
import { task } from "./activity.ts";
import { approvals } from "./approvals.ts";
import { chats } from "./chats.ts";

const SCENARIO = "s-many";

type Bot = {
  id: number;
  title: string;
  said: string;
  picture?: string;
  members?: number[];
  pinnedAt?: number;
  archived?: boolean;
  label?: string;
};

const BOTS: readonly Bot[] = [
  { id: 2, title: "Release notes", picture: "📚", said: "Both drafts are ready for 2.4." },
  { id: 3, title: "Triage inbox", picture: "🦉", said: "Sorted 12 new issues by area." },
  { id: 4, title: "Fix login redirect", picture: "🛠️", said: "Tests failed on auth/callback" },
  { id: 5, title: "Flaky checkout test", picture: "🐝", said: "Timed out after 20 min" },
  { id: 6, title: "Rate limit", picture: "🧭", said: "Adding the limit" },
  { id: 7, title: "Tidy the docs", picture: "🌱", said: "Tidied 4 pages this morning." },
  { id: 8, title: "Tech news brief", picture: "📈", said: "Today's brief is in your inbox." },
  { id: 9, title: "Weekly digest", picture: "🦊", said: "Last week's digest went out Monday." },
  {
    id: 10,
    title: "Design review",
    members: [7, 11],
    pinnedAt: 1_699_000_000_000,
    said: "Mocks are in the doc",
  },
  {
    id: 11,
    title: "Bump the dependencies",
    picture: "🎨",
    said: "Checking which packages are behind.",
  },
  { id: 12, title: "Changelog", picture: "📚", said: "Collecting the merged pull requests." },
  { id: 13, title: "Release checklist", picture: "🔭", said: "Running the release checks." },
  {
    id: 14,
    title: "Onboarding emails",
    picture: "🐙",
    pinnedAt: 1_699_100_000_000,
    said: "Sent the welcome series to 3 test users",
  },
  { id: 15, title: "Invoice chaser", picture: "📈", said: "Two invoices are past due." },
  { id: 16, title: "Standup notes", picture: "🦉", said: "Notes for Tuesday are posted." },
  { id: 17, title: "SEO audit", picture: "🔭", said: "Found 6 pages without a description." },
  { id: 18, title: "Contract review", picture: "📚", said: "The renewal clause changed." },
  { id: 19, title: "Hiring pipeline", picture: "🌱", said: "Three candidates moved to onsite." },
  { id: 20, title: "Expense report", picture: "📈", said: "October's report is filed." },
  { id: 21, title: "Podcast notes", picture: "🎨", said: "Show notes for episode 42 are drafted." },
  { id: 22, title: "Translate docs", picture: "🦊", said: "The Portuguese pages are done." },
  { id: 23, title: "Bug bash", picture: "🐝", said: "Filed 9 bugs from the session." },
  { id: 24, title: "Customer calls", picture: "🐙", said: "Summarised Friday's two calls." },
  { id: 25, title: "Data export", picture: "🛠️", said: "The CSV export is in the drive." },
  { id: 26, title: "Status page", picture: "🧭", said: "All systems normal." },
  { id: 27, title: "Pricing page", picture: "🎨", said: "Updated the plan comparison table." },
  { id: 28, title: "Team lunch", picture: "🌱", said: "Booked Thursday at 12:30." },
  {
    id: 29,
    title: "Old experiment",
    picture: "🔭",
    archived: true,
    said: "Nothing more to try here.",
  },
  {
    id: 30,
    title: "Archived scraper",
    picture: "🐙",
    archived: true,
    said: "The site blocks scraping now.",
  },
];

/** The new lines bots 11 to 13 say once the app is connected: results the person has not opened yet. */
const NEW_LINES: Readonly<Record<number, string>> = {
  11: "Opened PR #41, 12 packages updated",
  12: "Changelog for 2.4 drafted",
  13: "All 9 checks done",
};

/** The bots as this run holds them, after what a person did to them and what they said since. */
let bots: Bot[] = [];
/** Removed for good in this run. */
const deleted = new Set<number>();
/** The calls a person answered in this run. */
const decided = new Set<number>();
/** Whether bots 11 to 13 have said their new lines in this run. */
let spoke = false;

const GATE = {
  status: "sleeping",
  phase: "call",
  signals: [{ signal: "app.approval", key: "decision" }],
};

/**
 * The live tasks: Main thinks while a subagent reads the docs for it, Rate limit runs a tool, Fix login redirect and
 * Flaky checkout test are stuck, and Release notes and Triage inbox each wait on a call parked at the gate.
 */
const graph = (): unknown => ({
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
      ...(decided.has(21)
        ? []
        : [
            task(20, "pi.generation", 2, {
              state: { status: "waiting", phase: "tools", on: [21], policy: "allSettled" },
            }),
            task(21, "pi.tool", 2, {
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

/** Every socket of s-many is sent the session again, as the Worker sends it after a change to a chat. */
const resend = (): void => {
  for (const each of sockets)
    if (each.data.id === SCENARIO)
      send(each, { type: "session.snapshot", session: sessionOf(each) });
};

const decide = approvals.commands?.["approval.decide"];
const chatsManage = chats.commands?.["conversation.manage"];
const manage = (
  socket: Socket,
  command: FixtureCommand<"conversation.manage">,
  result: FixtureReceipt<"conversation.manage">,
): boolean => {
  const bot = bots.find(({ id }) => id === command.conversationId);
  if (bot === undefined || deleted.has(bot.id)) return false;
  const { action } = command;
  if (action.kind === "rename") {
    const name = String(action.title ?? "")
      .trim()
      .slice(0, 80);
    bot.title = name === "" ? "New bot" : name;
  } else if (action.kind === "picture" && typeof action.picture === "string") {
    bot.picture = action.picture;
  } else if (action.kind === "label") {
    const label = String(action.label ?? "")
      .trim()
      .slice(0, 40);
    if (label === "") delete bot.label;
    else bot.label = label;
  } else if (action.kind === "archive") {
    if (action.archived === true) bot.archived = true;
    else delete bot.archived;
  } else if (action.kind === "pin") {
    if (action.pinned === true) bot.pinnedAt = Date.now();
    else delete bot.pinnedAt;
  } else if (action.kind === "delete") {
    deleted.add(bot.id);
  } else return false;
  resend();
  send(socket, { ...result, ok: true });
  return true;
};

export const many: Feature = {
  select() {
    bots = BOTS.map((bot) => ({ ...bot, ...(bot.members ? { members: [...bot.members] } : {}) }));
    deleted.clear();
    decided.clear();
    spoke = false;
  },
  rows: (socket: Socket) =>
    socket.data.id !== SCENARIO
      ? []
      : [
          // The subagent's conversation, which a task of Main's owns (Main's row and line are conversations.ts's).
          { id: 31, owner: { conversationId: 1 } },
          ...bots
            .filter(({ id }) => !deleted.has(id))
            .map((bot) => ({
              id: bot.id,
              title: bot.title,
              said: bot.said,
              ...(bot.archived === true ? { archived: true } : {}),
              ...(bot.pinnedAt === undefined ? {} : { pinnedAt: bot.pinnedAt }),
              ...(bot.label === undefined ? {} : { label: bot.label }),
              ...(bot.members === undefined
                ? { picture: bot.picture ?? "🤖" }
                : { members: bot.members }),
            })),
        ],
  snapshot: (socket: Socket) =>
    socket.data.id === SCENARIO ? { activity: graph(), scheduled: scheduled() } : {},
  connected(socket: Socket) {
    if (socket.data.id !== SCENARIO || spoke) return;
    spoke = true;
    // Three bots finish while the app is open: each says a new line the person has not read yet.
    setTimeout(() => {
      for (const [id, said] of Object.entries(NEW_LINES)) {
        const bot = bots.find((each) => each.id === Number(id));
        if (bot !== undefined) bot.said = said;
        sayInRow(socket, Number(id), said);
      }
    }, 400);
  },
  commands: {
    // A chat of s-many is managed here; any other scenario's by the person's chats (chats.ts).
    "conversation.manage"(socket, command, result) {
      if (socket.data.id === SCENARIO && manage(socket, command, result)) return;
      if (socket.data.id === SCENARIO) {
        send(socket, {
          ...result,
          ok: false,
          error: {
            code: "refused",
            message: "Only a chat you started in this session can be managed.",
          },
        });
        return;
      }
      chatsManage?.(socket, command, result);
    },
    // The gate's answer as approvals.ts records it, and s-many's call leaves its graph.
    "approval.decide"(socket, command, result) {
      decide?.(socket, command, result);
      if (socket.data.id !== SCENARIO) return;
      decided.add(Number(command.taskId));
      for (const each of sockets)
        if (each.data.id === SCENARIO) send(each, { type: "session.activity", activity: graph() });
    },
  },
  open: [
    (request, { url }) => {
      if (url.pathname !== "/test/said" || request.method !== "POST") return undefined;
      return request.json().then((body: { id: number; said: string }) => {
        const bot = mode.scenario === SCENARIO ? bots.find(({ id }) => id === body.id) : undefined;
        if (bot !== undefined) bot.said = body.said;
        const socket = [...sockets].find((each) => each.data.id === mode.scenario);
        if (socket !== undefined) sayInRow(socket, body.id, body.said);
        return json({ ok: true });
      });
    },
  ],
};
