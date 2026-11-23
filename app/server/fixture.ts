// The fixture backend `bun exact.mjs test web` runs: the repository's one session ("repo") and its session socket speaking
// the session protocol (src/protocol.ts), no real network. The app opens only that session, so a test picks what it holds:
// the scenario names a set of entries and conversations below (s-alpha, s-chats, ...), and a socket opened after the test set
// it holds that one. The tests steer the fixture through /test/*:
//   GET | PUT | DELETE /api/config  the session's config override: the file's keys and the override in force ("s-config"
//                                    opens with one), written by PUT {"text": "record: false"} and cleared by DELETE. A text
//                                    the Worker would refuse answers 400 with its message.
//   GET | PUT | DELETE /api/spend   the workspace's weekly pool of model spend ("s-config" opens with $50 of it and $12.40
//                                    used), set by PUT {"usd": 80} and cleared by DELETE as the Worker does: each write
//                                    sends every socket session.spend, and a pool out of range answers 400 with its message.
//   GET | POST | DELETE /api/apps…  the workspace's apps, the catalog, vault logins and Secure Forms
//                                    (src/workspace-apps.ts), kept here in memory. s-form opens with one Secure Form for
//                                    conversation 1 asking for a Linear API key; answering it adds that app. s-apps opens
//                                    with Linear connected as two accounts, Notion disconnected and a command server.
//                                    A sign-in answers a provider's page and waits until /test/mode {"signIn": "finish"}
//                                    connects it (as ana@example.com), or {"signIn": "refuse"} drops it.
//   GET /api/machine, POST /api/machine/recover | reset  the workspace's computer (src/computer-route.ts): 2.4 GB of
//                                    10 GB used; s-machine-full opens 93% full; s-machine-busy opens with a reset
//                                    running, so every action answers 409 until /test/mode {"machine": ""} ends it.
//                                    A reset leaves 0.2 GB; s-machine-partial's names a skill it could not write back
//                                    and a command server that did not answer.
//   GET /api/devices, DELETE /api/devices/<id>  the person's devices (src/device-routes.ts): an iPhone (the fixture's
//                                    token's device, `current` when a request carries it), a work laptop and the older
//                                    devices, each removed by its DELETE; GET /test/received/devices.revoke/<n> counts them.
//                                    Revoking the iPhone refuses the fixture's token, as POST /test/revoke-phone does.
//   POST /test/mode {"auth": bool, "cookie": bool, "identity": string, "offline": bool, "deaf": bool, "tokens": string,
//                    "sessions": string, "socket": string, "scenario": string, "served": bool,
//                    "workspaceDelete": string, "devices": string, "frameAncestors": string, "primary": string}
//        scenario: which fixed session the repository's socket holds from the next connection on ("s-alpha" at first).
//        frameAncestors: the `frame-ancestors` an embedded page's grant is served with ("" for none, and again at each
//          scenario), for a native host, whose frame of the page is not under the web app's origin: the Worker's
//          `'self' exact.invalid` (src/pages.ts, `pageHeaders`) there proves the app still draws it.
//        served: false serves no repository: GET /api/sessions lists none and its socket answers 404.
//        primary: how GET /api/workspaces/<id>/primary-bot answers, which the app asks before it opens a workspace:
//          "ok", or "hold" (it waits until "ok" again, as a slow Worker would).
//        workspaceDelete: how DELETE /api/workspaces/<id> answers: "ok" (the workspace leaves the list) or "refused"
//          (500 with the Worker's error).
//        auth: demand a device token, as the Worker does when Cloudflare Access is absent.
//        cookie: behind Cloudflare Access: demand the cookie "CF_Authorization" on every API request and socket, and refuse a
//          bearer token or ?token= (the Worker never reads one there). The Exact web test harness serves the page from
//          another origin than this fixture, and a page's fetch sends no cookie across origins, so the page cannot carry one.
//        sessions: how GET /api/sessions answers: "ok", "redirect" (302 to the Access sign-in, as when the cookie expired)
//          or "broken" (500).
//        socket: how a session socket is taken: "ok", "flap" (accepted, then closed at once), "stall" (the handshake
//          never completes) or "silent" (accepted, then saying nothing and never closing: the connection that stops
//          delivering without closing, which the app must notice and recover from when a later one speaks again).
//        identity: the name GET /api/identity answers with, "kim" at first ("" answers 404).
//        offline: close every socket and refuse new ones until it is false.
//        deaf: ignore every command a client sends (a drop before the server read it) until it is false.
//        tokens: what POST /api/tokens answers: "ok" (a token, "pst_minted_<n>" for the nth in this test), "forbidden" (403) or "disabled" (404), as the Worker does,
//          or "broken" (500 with no JSON body). Each token minted joins the devices as `dev_minted_<n>`.
//        devices: how /api/devices answers: "ok", or "broken" (500 with the Worker's error).
//   POST /test/revoke-phone                 revokes the iPhone, the fixture's token's device, from elsewhere: the token is
//                                           refused from then on and its sockets close with 1008, as the Worker does.
//   POST /test/typing {"usernames": [...]}  another person's typing, to every open socket.
//   POST /test/finish                       the streamed answer of session s-stream is committed.
//   GET  /test/sockets/<n>                  200 only while exactly n sockets are open, else 409.
//   GET  /test/typing/<true|false>          200 only when the last presence.typing frame a client sent says so.
//   GET  /test/username/<name>              200 only when a socket was opened with ?username=<name>.
//   GET  /test/received/<type>/<n>          200 only when exactly n commands of that type were read; the type
//                                           "identity" counts the GET /api/identity requests.
//   GET  /test/credentials/<n>              200 only when exactly n API requests or sockets carried a bearer token (an
//                                           Authorization header or ?token=).
// Scenarios with tools: s-tools holds a request with a finished result, a failed one with diagnostics, a call with no result and
// no run to answer it, and a result without its request; s-toolrun has a run in flight, with a call running, one done and
// one waiting.
// s-new is a workspace just made: its Main's conversation holds nothing yet.
// s-zone holds three user and assistant entries at 2023-11-04 20:00, 2023-11-14 22:15 and 2023-11-15 00:10 UTC.
// s-laptop holds a turn that ran one command on the person's laptop and one on the cloud computer, and its /api/machine
// lists two connected machines; s-laptop-no-disk lists them beside a computer that did not answer.
// s-dupe holds one assistant entry whose two tool calls share an id. s-group holds two assistant entries that call tools
// with nothing but their own words between them: one group of nine calls, more than a long group shows at once. s-split
// holds a call, the assistant's own words and a second call, so each call stays an entry of its own.
// Sessions with every kind of entry (s-kinds), and a run in flight with a retry and queued messages (s-queue).
// Retired work items: s-work holds a main conversation and the conversations eight work items ran in before the coding
// agent left the core, readable as history; conversation 8 carries the quiet machine line a control wrote there.
// s-work-history adds the failed item's original request and setup failure to its durable conversation view.
// s-work-preparing has the request before setup finishes; an earlier model failure is still in pi.live.
// s-computer holds a turn in which the bot handed the person the browser's screen with browser_take_over.
// s-nudge holds a turn the model ended with nothing, the host's nudge after it, and the answer that followed.
// s-trigger holds a turn in which the bot made an event trigger: its result's details carry the URL, the key and the
// trigger's email address.
// s-undelivered is a connection the network stopped delivering on: it opens and never says anything, so the app has to
// notice that it is not live (see platform.test.contract). The shot takes it by name.
// s-said holds Main and a bot, "Release notes", that each answered in Markdown: the snapshot lists each with one line
// of the last thing it said, as plain text, as the Worker lists it (src/said.ts). A message to Main there is answered in
// Markdown, and every socket is sent Main's row with that answer's line (conversation.created), as the Worker sends it.
// s-group-chat holds a group, Launch, of Main and the person's bot Researcher (40), where each answered the person.
// s-group-member holds Main's own chat after it took a turn for a group: the group's message reached it as its input
// (app.group-relay) and it answered there, between two exchanges with the person, which are all its chat shows.
// s-group-triggers holds Main's own chat after two of a group's turns, each of which made a trigger.
// s-script-image holds a turn whose script took a screenshot and showed it with image(): the result carries the image,
// as code mode gives it to the model, and the bot says it is above.
// s-quiet holds a main conversation and a second one, so nothing waits for a person. s-people adds to it two people's
// prompts, the speaker named in front as the host writes it, and a message handed to a retired work item's worker.
//   GET /test/prompt/<conversationId>/<encoded text>  200 only when the last prompt.submit says so.
//   GET /test/prompt-images/<n>                       200 only when the last prompt.submit carried n images.
//   POST /api/voice-notes?conversationId=&requestId=&durationMs=&username=  a voice note, as the Worker takes one: the
//        transcript of every voice note is VOICE_TRANSCRIPT, and the person's message carrying it, marked as a voice note,
//        reaches the conversation on every socket. POST /test/mode {"voice": "unavailable"} refuses it as the Worker
//        does without its AI binding.
//   GET /test/voice/<type>                            200 only when the last voice note was sent as that media type with
//                                                     a body, under a request id.
// Sessions with an image: s-images holds a person's message that carries a chart, and a queued message with one.
// s-quote holds an agent's long answer, a teammate's message, and a request that already carries the quote it answers.
//   GET /test/opened/<conversationId>                 200 only when the last conversation.open names it.
// Activity: s-activity holds eight live tasks in session.snapshot (a subagent's run tagged with the conversation it
// works for, a stuck one, plumbing), the four bots they work in and two scheduled instructions. POST /test/activity {"tasks": "none"} sends session.activity with no task ("graph"
// sends the graph again). POST /test/scheduled {"scheduled": "none"} sends session.scheduled with none ("two" sends
// both again). Its recurring instruction carries its routine's two last runs, one succeeded and one failed;
// schedule.pause and schedule.resume mark or unmark a row as the Worker does.
//   GET  /test/cancelled/<id>               200 only when the last schedule.cancel names that instruction.
// Approval rules: approval.rules reads and changes the workspace's Auto Review and its rules, kept here per scenario;
// a change that loosens them answers code "confirm" until it is sent confirmed, as the Worker does.
// Approvals: s-approvals holds two calls parked at the approvals gate in the main conversation, as the Worker's activity
// graph carries them: a worker's GitHub comment a person asked for (no deadline, Always allow offered), and a message
// a routine drafted (expires, its words editable). approval.decide drops the call it answers from the graph, as a call
// that runs or ends leaves it.
//   GET  /test/decided/<taskId>/<decision>  200 only when the last approval.decide answered that task so; with
//                                           ?body=<words>, only when it carried those edited words too.
// Questions: s-question holds a question the main conversation's bot asked with `ask` (task 35, parked on the same
// signal, its answer the decision's body) and the Secure Form of s-form, so Needs you lists both; the person's
// workspaces are "Trip planning", where nothing waits, and "Taxes", where two things do.
// Extensions: s-extension holds two `load_extension` calls of the main conversation's bot parked on the person's
// approval (docs/adr/0003-extensions-and-laptops.md): a new extension, its code whole (task 37), and a changed one, its
// change since the person last approved it (task 38). approval.decide drops the call it answers, as in s-approvals.
// Drafts: s-draft starts with a stored draft for the person who connects (words, a quote and an image reference), and
// every session keeps drafts per person, as the Worker does. POST /test/draft clears them; GET /test/draft reads the
// last one saved and whose it was.
// s-busy holds six pieces of work live at once, for a sheet watched while the session updates: POST /test/activity
// {"tasks": "busy", "step": n} sends step n of busyGraph (2 changes only what no row shows, 3 what one row says, 4
// puts a working row to sleep, 5 starts a second background subagent).
// Chats: s-chats holds the main conversation, one call parked at the approvals gate (so Needs you shows) and
// `conversation.create`, which makes chat 40 onward; the first message in a chat titles it "Retry the deploy", as the
// Worker's naming task does.
// s-long-repo serves a repository whose owner/name is 20 characters, the widest name a sidebar header must truncate:
// s-chats holds the same rows, so only the name differs.
// Sessions with history: s-history opens on its newest entries, with older ones to load; s-gap opens on its oldest
// two and, after a reconnect, on its newest, leaving the entries between as a gap to fill.
// s-deaf keeps its socket open and reads nothing a client sends, as a half-open connection does.
// Library: s-library holds three things the bots made, newest first: a page the main bot shares by link, a page another
// bot keeps private, and a file. library.manage changes them as the Worker does and sends session.library after it.
//   GET  /test/library/<id>/<action>        200 only when the last library.manage did that to that item.
// Embedded pages: s-embed holds a turn in which Main published "Launch checklist" (p50) with embed, so its row shows
// the page, and the Library lists it as embedded; a later turn published "Release notes" (p51), which the Library holds
// only once POST /test/publish {"id": "p51"} publishes it. The checklist posts "Mark step 2 done" to its parent twice as
// it loads, with nobody's press (a test cannot press inside a sandboxed frame), and twice more on each click; the notes
// post "Approve the notes". library.grant answers the grant of a page's current snapshot over the socket, a new one
// each time, as the Worker does. A prompt.submit naming an embedded page the Library holds lands in Main's conversation marked as from
// the page, as the Worker's admitPageMessage writes it, and /test/prompt/<n>/page <id>/<text> then holds.
//   POST /test/publish {"id": "p50", "post": string, "repeat": n}  publishes the page (again): a new snapshot, which
//                                           posts `post` repeated n times from then on; every socket gets the Library.
//   GET  /api/pages/<id>                    303 to the page's grant, as src/pages-route.ts answers a signed-in open.
//   GET  /api/p/repo/<grant>/               the page, under the Worker's sandbox CSP, with no sign-in in any mode. The
//                                           fixture is not the web app's origin, so it leaves out `frame-ancestors`
//                                           unless POST /test/mode {"frameAncestors"} names one.
//                                           GET /test/received/page.<id>/<n> counts its loads; an expired grant is 404.
//   POST /test/grant-clock {"advance": ms}  moves the session's clock on, so the grants minted before run low.
// Details: s-details holds Main, a bot of the person's own, Research (chat 40, labelled Analyst), and a group of the
// two, Planning (chat 41). Main and Research each have a
// routine (Research's recurring, with two runs; Main's once), Research with a webhook routine, the Library of
// s-library, and Main's turn that hands the person the browser's screen. Its browser answers as the Worker's does:
//   GET  /api/triggers, DELETE /api/triggers/<id>   the workspace's webhook routines (src/trigger-routes.ts).
//   GET  /api/computer/still?chat=<n>     a still of that bot's screen; 204 while POST /test/mode {"computer":
//                                         "asleep"} says the browser is not running.
//   GET  /api/computer/screen/            the live screen's page; POST show, record, record/stop, record/cancel and
//                                         GET status as src/browser.ts answers them.
//   GET  /test/computer/<call>            200 only when the last browser call was that one, such as `show-40` or
//                                         `record-stop-40` (with ?description=<words>, only when it carried them).
const PORT = Number(process.env.PORT ?? 4801);
const TOKEN = "pst_fixture";
// Signed in as kim unless a test says otherwise, as behind Cloudflare Access.
/** The session's config override, as the Worker keeps it; `s-config` starts with one in force. */
type FixtureOverride = { readonly text: string; readonly by: string; readonly at: number };
const configFile = { keys: ["maxDailySpend", "record"] as string[], problem: "" };
let configOverride: FixtureOverride | null = null;
/** The workspace's weekly pool of model spend in US dollars, or null while it has none. */
let spendPool: number | null = null;
/** The week's spend against it, and its reset: next Monday 2023-11-20 at 00:00 UTC. */
const spendUsage = () => ({
  usedUsd: 12.4,
  ...(spendPool === null ? {} : { poolUsd: spendPool }),
  resetAt: 1_700_438_400_000,
});

/** The workspace's computer as the Worker answers /api/machine: its disk, and a reset under way in s-machine-busy. */
const machine: { used: number; total: number; running: "" | "recover" | "reset" } = {
  used: 2_400_000_000,
  total: 10_000_000_000,
  running: "",
};

/** Two machines a person connected (src/laptop/connector.mjs), as their hellos named them. */
const LAPTOPS = [
  {
    name: "ada-mbp",
    os: "macOS 15.1 (arm64)",
    shell: "/bin/zsh",
    home: "/Users/ada",
    connectedAt: 1_700_000_000_000,
  },
  {
    name: "studio",
    os: "Linux 6.8.0 (x64)",
    shell: "/bin/bash",
    home: "/home/ada",
    connectedAt: 1_700_000_000_000,
  },
];

/** The Worker's /api/machine, from memory: a recovery ends two commands, a reset empties the disk. */
async function machineAnswer(request: Request, path: string): Promise<Response> {
  const action = path === "/api/machine" ? "" : path.slice("/api/machine/".length);
  if (action === "") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    // s-laptop-no-disk: the cloud computer does not answer, and the person's machines are connected all the same.
    if (mode.scenario === "s-laptop-no-disk")
      return json({ error: "The computer did not answer.", laptops: LAPTOPS });
    return json(
      machine.running === "reset"
        ? { running: "reset" }
        : {
            disk: { used: machine.used, total: machine.total },
            ...(machine.running === "" ? {} : { running: machine.running }),
            // s-laptop: the person's own machines connected now, as src/laptop/hub.ts lists them.
            laptops: mode.scenario === "s-laptop" ? LAPTOPS : [],
          },
    );
  }
  if (action !== "recover" && action !== "reset") return json({ error: "Not found" }, 404);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  // Counted as GET /test/received/machine.<action>/<n> reads it: a cancelled confirmation sends nothing.
  received.set(`machine.${action}`, (received.get(`machine.${action}`) ?? 0) + 1);
  if (machine.running !== "")
    return json(
      {
        ok: false,
        busy: true,
        error: `The computer's ${machine.running === "reset" ? "reset" : "recovery"} is still running; wait for it to finish`,
      },
      409,
    );
  if (action === "reset") {
    machine.used = 200_000_000;
    // s-machine-partial: the reset could not write one saved skill back, and one command server did not answer.
    return json(
      mode.scenario === "s-machine-partial"
        ? { ok: true, unrestored: ["weekly-summary"], serversDown: ["linear"] }
        : { ok: true },
    );
  }
  return json({ ok: true, ended: 2 });
}

/** The workspace's apps as the Worker answers /api/apps, and the Secure Forms waiting; `s-form` opens with one. */
type FixtureForm = {
  readonly id: string;
  readonly kind: "login" | "secret";
  readonly conversationId: number;
  readonly label: string;
  readonly reason: string;
  readonly host: string;
  readonly askedAt: number;
};
type FixtureAccount = { id: string; label: string; who: string; status: string };
type FixtureApp = {
  id: string;
  name: string;
  title: string;
  catalog?: string;
  type: string;
  line: string;
  site: string;
  signIn: "oauth" | "token" | "none";
  many: boolean;
  tokenHint?: string;
  url?: string;
  command?: string;
  accounts: FixtureAccount[];
  tools: { name: string; description: string; on: boolean }[];
};
/** The catalog, as src/catalog.ts lists entries: GitHub and Slack take a token, the rest sign in with OAuth. */
const CATALOG = [
  {
    id: "github",
    title: "GitHub",
    line: "Repositories, issues and pull requests",
    category: "Engineering",
    featured: true,
    many: false,
    signIn: "token" as const,
    tokenHint: "Personal access token (ghp_…)",
  },
  {
    id: "slack",
    title: "Slack",
    line: "Read and post in your Slack",
    category: "Communication",
    featured: true,
    many: false,
    signIn: "token" as const,
    tokenHint: "Bot token (xoxb-…)",
  },
  {
    id: "linear",
    title: "Linear",
    line: "Issues, projects and cycles",
    category: "Engineering",
    featured: true,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "notion",
    title: "Notion",
    line: "Pages and databases",
    category: "Productivity",
    featured: true,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "sentry",
    title: "Sentry",
    line: "Errors and performance",
    category: "Engineering",
    featured: false,
    many: true,
    signIn: "oauth" as const,
  },
  {
    id: "todoist",
    title: "Todoist",
    line: "Tasks and projects",
    category: "Productivity",
    featured: false,
    many: false,
    signIn: "oauth" as const,
  },
];
const MCP_TOOLS = [
  { name: "search", description: "Search everything", on: true },
  { name: "read", description: "Read one item", on: true },
];
const apps = {
  seq: 0,
  installed: [] as FixtureApp[],
  logins: [] as { id: string; site: string; username: string; totp: boolean }[],
  forms: [] as FixtureForm[],
  /** Slack (src/slack.ts): whether a signing secret is kept, and the bot that answers. */
  slack: { configured: false, bot: 1 },
  /** The sign-in a provider's page holds open: its app, the account it signs in again, and a new one's label. */
  signIn: undefined as { app: string; account: string; label: string } | undefined,
};
/** An app as a catalog entry adds it: Needs auth until an account signs in. */
const fromCatalog = (id: string, entry: (typeof CATALOG)[number]): FixtureApp => ({
  id,
  name: entry.id,
  title: entry.title,
  catalog: entry.id,
  type: "catalog",
  line: entry.line,
  site: `https://${entry.id}.example`,
  signIn: entry.signIn,
  many: entry.many,
  ...(entry.signIn === "token" ? { tokenHint: entry.tokenHint } : {}),
  accounts: [],
  tools: entry.signIn === "oauth" ? MCP_TOOLS.map((tool) => ({ ...tool })) : [],
});
/** Grok Bot's statuses: Connected while an account works, Disconnected when all were refused, else Needs auth. */
const statusOf = (app: FixtureApp): string =>
  app.signIn === "none"
    ? "connected"
    : app.accounts.some((each) => each.status === "connected")
      ? "connected"
      : app.accounts.length > 0
        ? "disconnected"
        : "needs-auth";
/** The bots the Slack section offers, as src/slack.ts lists them: the main bot first. */
const SLACK_BOTS = [
  { id: 1, name: "Main" },
  { id: 2, name: "Research" },
];

/** The keys a document names, as the Worker's own parse reads them: one per line, before its colon. */
const overrideKeys = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => /^([\w]+)\s*:/.exec(line)?.[1] ?? "")
    .filter((key) => key !== "");

const mode = {
  auth: false,
  cookie: false,
  identity: "kim",
  offline: false,
  deaf: false,
  tokens: "ok",
  sessions: "ok",
  socket: "ok",
  scenario: "s-alpha",
  resetId: "",
  served: true,
  voice: "ok",
  workspaceDelete: "ok",
  devices: "ok",
  computer: "ok",
  frameAncestors: "",
  primary: "ok",
};
/** The GET /primary-bot answers held while `mode.primary` is "hold", released when it is "ok" again. */
let primaryHeld: (() => void)[] = [];
/** The host's nudge after an empty answer, as src/protocol.ts's EMPTY_ANSWER_NUDGE says it to the model. */
const EMPTY_ANSWER_NUDGE =
  "Your last turn ended with no words for the person and no tool call, so they saw nothing. Carry on: call the tool " +
  "you meant to call, or answer them.";
/** The key s-trigger's create_trigger made, which its result's details carry for the person. */
const TRIGGER_KEY = "pst_7f3a9c2e5b1d4f6a8c0e2b4d6f8a1c3e5b7d9f0a2c4e6b8d1f3a5c7e9b0d2f4a";
/** The email alias s-trigger's create_trigger made: mail to the workspace's address with it as the `+tag` fires it. */
const TRIGGER_EMAIL_ALIAS = "1-6e2d9a4c8b1f3e5a7c9d0b2f4a6c8e1d";
/** What every voice note says, as the stand-in for Workers AI's transcriber hears it. */
const VOICE_TRANSCRIPT = "Remind me to call Ana at five.";
/** The last voice note the app sent: its media type, size and request id. */
let lastVoice = { type: "", bytes: 0, requestId: "" };
let voiceNotes = 0;
/** The title the agent gave the repository's session after the work it is for, as `/api/sessions` lists it. */
const SESSION_TITLE = "Fix the deploy's rollback";
/** The repository `s-long-repo` serves: a 20-character `owner/name`, long enough to fill a 300-point sidebar's header. */
const LONG_REPO = "0x7067/pi-superagent";

let lastTyping: boolean | undefined;
const usernames = new Set<string>();
let lastPrompt: string | undefined;
let lastPromptImages = 0;
let lastOpened: number | undefined;
/** Each person's draft, as the Worker keeps it under the person's name: what they were writing, not the session's. */
const drafts = new Map<string, unknown>();
/** The last draft a client saved, and whose it was, as `/test/draft` reads it back. */
let lastDraft: unknown = null;
let lastDraftOf = "";

/** The last fork the app asked for, as `/test/forked/<conversation>/<entry>/<direction>` reads it. */
let lastFork: { conversationId: number; entryId: number; direction: string } | undefined;
// The conversations forked from a message in this run: what every socket of a scenario sees, as the session's real
// store would.
const forkedViews = new Map<number, unknown[]>();
/** The conversations a fork made, with the name their first request gave them and the chat they were forked from. */
const forkedConversations = new Map<number, { title: string; parent: number }>();
/** The chats a person removed for good here: their rows are gone, and nothing opens them. */
const deletedChats = new Set<number>();
let forkSeq = 0;
// The chats a person started in this run, as the Worker's own chat document keeps them: the name the agent gave, the
// name the person gave (which wins while it is set), and the two attributes of the row. A chat a person removed for
// good leaves this list, and nothing opens it again.
// The pictures a bot may wear and the one it wears until a person picks another, as src/protocol.ts gives them.
const BOT_PICTURES = ["🤖", "🦊", "🦉", "🐙", "🐝", "🌱", "🔭", "📚", "🧭", "🛠️", "🎨", "📈"];
const isBotPicture = (value: unknown): value is string =>
  typeof value === "string" && BOT_PICTURES.includes(value);
const defaultBotPicture = (id: number): string =>
  BOT_PICTURES[1 + (id % (BOT_PICTURES.length - 1))]!;
const personChats: {
  id: number;
  title: string;
  rename?: string;
  archived?: boolean;
  pinnedAt?: number;
  picture?: string;
  label?: string;
  members?: number[];
}[] = [];
/** The webhook routines of s-details, as the Worker lists them; a DELETE takes one away for the rest of the test. */
const hooksDetails = () => [
  {
    id: "40-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
    conversationId: 40,
    instruction: "Triage the new Sentry issue",
    createdAt: 1_700_000_000_000,
    by: "kim",
    url: "https://agent.example/api/hooks/40-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  },
];
let hooks: ReturnType<typeof hooksDetails> = [];
/** The last call the app made to the browser, and the recording under way. */
let lastComputer = "";
let lastTaught = "";
let recordingAt = 0;
let recordingBot = 0;
const received = new Map<string, number>();
let credentials = 0;
// Each mint returns a distinct token so a test can tell an old one from a new one.
let minted = 0;

/** A device as the Worker's /api/devices lists it (src/devices.ts); `current` is the fixture's own token's device. */
type FixtureDevice = {
  readonly id: string;
  readonly label: string;
  readonly issuedAt?: number;
  readonly expiresAt: number;
  readonly lastUsedAt?: number;
  readonly older: boolean;
};
/**
 * The person's devices: a laptop, the phone that holds the fixture's token, and the older tokens issued before ids,
 * all used in November 2023. Each mint adds one, never used.
 */
const seededDevices = (): FixtureDevice[] => [
  {
    id: "dev_phone",
    label: "iPhone",
    issuedAt: 1_699_500_000_000,
    expiresAt: 1_707_276_000_000,
    lastUsedAt: 1_699_990_000_000,
    older: false,
  },
  {
    id: "dev_laptop",
    label: "Work laptop",
    issuedAt: 1_699_000_000_000,
    expiresAt: 1_706_776_000_000,
    lastUsedAt: 1_700_000_000_000,
    older: false,
  },
  {
    id: "older",
    label: "",
    expiresAt: 1_705_000_000_000,
    lastUsedAt: 1_699_800_000_000,
    older: true,
  },
];
let devices = seededDevices();
const PHONE_DEVICE = "dev_phone";
/** Whether the iPhone, the fixture's token's device, was revoked: its token is refused from then on. */
let phoneRevoked = false;

/**
 * Revokes the fixture's token as the Worker does (src/device-routes.ts): every request carrying it is refused, and each
 * socket it opened closes with code 1008 and src/protocol.ts's DEVICE_SIGNED_OUT.
 */
function revokePhone() {
  phoneRevoked = true;
  devices = devices.filter((each) => each.id !== PHONE_DEVICE);
  for (const socket of sockets)
    if (socket.data.phone) socket.close(1008, "This device was signed out");
}
/** The workspaces the person made in this run, newest first, with what waits for them in each. */
const workspaces: Array<{ id: string; title: string; pending?: number }> = [];
const workspacePrimaryBots = new Map<string, number>();
// How many sockets each session opened since the reset, so s-gap can differ between its first and its next.
const connections = new Map<string, number>();

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
};
/** The sheet's state as the Worker answers it: names and statuses, never a credential. */
const appsView = (signIn?: { id: string; url: string }) => ({
  ready: true,
  apps: apps.installed.map((app) => ({ ...app, status: statusOf(app) })),
  catalog: CATALOG.map((entry) => {
    const added = apps.installed.find((app) => app.catalog === entry.id)?.id;
    return {
      id: entry.id,
      title: entry.title,
      line: entry.line,
      category: entry.category,
      site: `https://${entry.id}.example`,
      featured: entry.featured,
      many: entry.many,
      signIn: entry.signIn,
      ...(added === undefined ? {} : { added }),
    };
  }),
  logins: apps.logins,
  forms: apps.forms,
  slack: {
    url: "https://agent.example/api/hooks/slack",
    configured: apps.slack.configured,
    replies: apps.installed.some(
      (app) => app.catalog === "slack" && app.accounts.some((each) => each.status === "connected"),
    ),
    bot: apps.slack.bot,
    bots: SLACK_BOTS,
  },
  ...(signIn === undefined ? {} : { signIn }),
});

/** The provider's page said yes (as ana@example.com) or no: the sign-in it held ends. */
function endSignIn(outcome: "finish" | "refuse") {
  const pending = apps.signIn;
  apps.signIn = undefined;
  if (pending === undefined || outcome === "refuse") return;
  const app = apps.installed.find((each) => each.id === pending.app);
  if (app === undefined) return;
  const again = app.accounts.find((each) => each.id === pending.account);
  if (again !== undefined) again.status = "connected";
  else if (app.many || app.accounts.length === 0)
    app.accounts.push({
      id: `acc_${++apps.seq}`,
      label: pending.label,
      who: "ana@example.com",
      status: "connected",
    });
  else app.accounts[0] = { ...app.accounts[0]!, who: "ana@example.com", status: "connected" };
}

/** The Worker's /api/apps, from memory: adds, removes and answers a form as src/workspace-apps.ts does. */
async function appsAnswer(request: Request, path: string): Promise<Response> {
  const [, , , collection, id, action] = path.split("/");
  const body = (request.method === "POST" ? await request.json().catch(() => ({})) : {}) as Record<
    string,
    unknown
  >;
  const text = (key: string): string =>
    typeof body[key] === "string" ? (body[key] as string) : "";
  const next = (prefix: string): string => `${prefix}_${++apps.seq}`;
  if (collection === undefined && request.method === "GET") return json(appsView());
  if (collection === "slack" && id === undefined) {
    if (request.method === "DELETE") {
      apps.slack = { configured: false, bot: 1 };
      return json(appsView());
    }
    if (typeof body.bot === "number") {
      if (!SLACK_BOTS.some((bot) => bot.id === body.bot))
        return json({ error: `No bot of this workspace has id ${body.bot}` }, 400);
      apps.slack.bot = body.bot;
    }
    if (typeof body.signingSecret === "string") {
      if (/\s/u.test(body.signingSecret.trim()) || body.signingSecret.trim() === "")
        return json(
          {
            error:
              "That is not a signing secret: copy it from your Slack app's Basic Information page",
          },
          400,
        );
      apps.slack.configured = true;
    }
    return json(appsView());
  }
  if (collection === "logins" && request.method === "DELETE" && id !== undefined) {
    const index = apps.logins.findIndex((each) => each.id === id);
    if (index === -1) return json({ error: "No such login" }, 404);
    apps.logins.splice(index, 1);
    return json(appsView());
  }
  const app = apps.installed.find((each) => each.id === collection);
  if (app !== undefined) {
    if (id === undefined && request.method === "DELETE") {
      apps.installed = apps.installed.filter((each) => each !== app);
      return json(appsView());
    }
    if (id === "accounts" && action !== undefined && request.method === "DELETE") {
      app.accounts = app.accounts.filter((each) => each.id !== action);
      return json(appsView());
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (id === "refresh") return json(appsView());
    if (id === "tools") {
      const off = Array.isArray(body.off) ? (body.off as string[]) : [];
      for (const tool of app.tools) tool.on = !off.includes(tool.name);
      return json(appsView());
    }
    if (id === "accounts") {
      if (text("token") !== "") {
        if (app.signIn !== "token")
          return json({ error: `${app.title} signs in with its provider, not a token` }, 400);
        const replaced = text("account") || (app.many ? "" : (app.accounts[0]?.id ?? ""));
        const account = {
          id: replaced || `acc_${++apps.seq}`,
          label: text("label"),
          who: app.catalog === "github" ? "octocat" : "",
          status: "connected",
        };
        const index = app.accounts.findIndex((each) => each.id === replaced);
        if (index === -1) app.accounts.push(account);
        else app.accounts[index] = account;
        return json(appsView());
      }
      if (app.signIn !== "oauth")
        return json({ error: `${app.title} takes a token, not a sign-in` }, 400);
      apps.signIn = { app: app.id, account: text("account"), label: text("label") };
      const signIn = {
        id: `sgn_${++apps.seq}`,
        url: `https://auth.example/authorize?app=${app.name}`,
      };
      return json(appsView(signIn));
    }
    return json({ error: "Not found" }, 404);
  }
  if (request.method === "DELETE") return json({ error: "No such app" }, 404);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (collection === "catalog" && id !== undefined) {
    const entry = CATALOG.find((each) => each.id === id);
    if (entry === undefined) return json({ error: `No catalog app is called ${id}` }, 404);
    if (apps.installed.some((each) => each.catalog === id))
      return json({ error: `${entry.title} is already added` }, 400);
    apps.installed.push(fromCatalog(`app_${String(++apps.seq).padStart(16, "0")}`, entry));
    return json(appsView());
  }
  if (collection === "custom") {
    const name = text("name").trim();
    if (name === "")
      return json(
        { error: "Add a custom connector with a name and a Remote HTTPS server URL, or a command" },
        400,
      );
    const command = text("type") === "command";
    if (!command && !text("url").startsWith("https://"))
      return json({ error: `"${text("url")}" is not a full https:// URL of an MCP server` }, 400);
    const args = Array.isArray(body.arguments) ? (body.arguments as string[]) : [];
    // A server that answers 401 signs in with OAuth (Needs auth); one with a header, or a command, lists its tools.
    const headers = Array.isArray(body.headers) ? body.headers : [];
    const oauth = !command && headers.length === 0;
    apps.installed.push({
      id: `app_${String(++apps.seq).padStart(16, "0")}`,
      name: name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
      title: name,
      type: command ? "command" : "remote",
      line: "",
      site: "",
      signIn: oauth ? "oauth" : "none",
      many: oauth,
      ...(command
        ? { command: [text("command"), ...args].join(" "), url: "http://localhost:8700/mcp" }
        : { url: text("url") }),
      accounts: [],
      tools: MCP_TOOLS.map((tool) => ({ ...tool })),
    });
    return json(appsView());
  }
  if (collection === "logins") {
    apps.logins.push({
      id: next("login"),
      site: text("site"),
      username: text("username"),
      totp: text("totp") !== "",
    });
    return json(appsView());
  }
  if (collection === "forms" && id !== undefined) {
    const form = apps.forms.find((each) => each.id === id);
    if (form === undefined) return json({ error: "No form waits under that id" }, 400);
    if (body.decline !== true) {
      if (form.kind === "secret")
        apps.installed.push({
          id: `app_${String(++apps.seq).padStart(16, "0")}`,
          name: form.label.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
          title: form.label,
          type: "api",
          line: form.host,
          site: "",
          signIn: "token",
          many: false,
          accounts: [{ id: `acc_${++apps.seq}`, label: "", who: "", status: "connected" }],
          tools: [],
        });
      else
        apps.logins.push({
          id: next("login"),
          site: form.host,
          username: text("username"),
          totp: false,
        });
    }
    apps.forms = apps.forms.filter((each) => each.id !== id);
    for (const socket of sockets) send(socket, { type: "session.forms", forms: apps.forms });
    return json(appsView());
  }
  return json({ error: "Not found" }, 404);
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
/** What a reply that cost something reports: the footer folds it away, and the fixed sums keep the words fixed. */
const spent = {
  input: 1200,
  output: 340,
  cacheRead: 8400,
  cacheWrite: 0,
  totalTokens: 9940,
  cost: { input: 0.0012, output: 0.0034, cacheRead: 0.0008, cacheWrite: 0, total: 0.0054 },
};
// Entries are stamped a minute apart from a fixed instant (2023-11-14 22:13:20 UTC), long before any test runs, so the
// transcript's times are fixed: an entry's id says its time.
const stamp = (id: number): number => 1_700_000_000_000 + id * 60_000;
/** A chart a person attached: what a real entry holds, a type and its bytes in base64 (120 by 80 pixels). */
const CHART =
  "iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAwUlEQVR42u3csQ2AIBRFUbYgcQKHdUoaWzaQDaQgfEg4N68lxBMrC1MprwUsfQoJNGjQAg0aNALQoAUaNGiBBi3QoEHreOicr+5AgwYNGjRo0KBBgwa9B/SMe0GDBg0aNGjQpz0waNCgQYMGDRo0aNCgQYMGDRr0yMWrzoIGDRo0aNCgQcecrc/dHWjQoEGDBg0aNGjQoEGDBg0aNGjQoEGDXg/tH+b/m/JGazzQoEELNGjQCECDFmjQoBUD7fNQzBr6k2DFSriMAgAAAABJRU5ErkJggg==";
function selectScenario(scenario: string) {
  // s-undelivered is a phone whose network stopped delivering: the connection opens and never says anything, which no
  // test can reach from a scenario alone, and the shot names it (scripts/app-shot.mjs takes a scenario, not a mode).
  if (scenario === "s-undelivered") mode.socket = "silent";
  // A scenario whose socket reads nothing a client sends: the other half of the same silence, which is what a
  // half-open connection gives a person who presses Send.
  mode.deaf = scenario === "s-deaf";
  mode.scenario = scenario;
  mode.frameAncestors = "";
  lastFork = undefined;
  forkedViews.clear();
  forkedConversations.clear();
  forkSeq = 0;
  personChats.length = 0;
  // s-group-chat keeps a bot of the person's and a group of it with Main, where both answered.
  if (scenario === "s-group-chat")
    personChats.push(
      { id: 40, title: "Researcher", picture: "🔭" },
      { id: 41, title: "Launch", members: [1, 40] },
    );
  deletedChats.clear();
  // s-details: a bot of the person's own, labelled, with its routines, its webhook and its Library.
  if (scenario === "s-details")
    personChats.push(
      { id: 40, title: "", rename: "Research", label: "Analyst", picture: "🔭" },
      // A group of both bots, which has no screen of its own.
      { id: 41, title: "", rename: "Planning", members: [1, 40] },
    );
  hooks = scenario === "s-details" ? hooksDetails() : [];
  lastComputer = "";
  lastTaught = "";
  recordingAt = 0;
  mode.computer = "ok";
  // s-config's snapshot also carries the week's model spend against a $50 pool, as the Worker sends it while the
  // workspace has one.
  spendPool = mode.scenario === "s-config" ? 50 : null;
  // s-config opens with a repair in force, as a person leaves one while the file is fixed: the line says so.
  configOverride =
    mode.scenario === "s-config"
      ? { text: "record: true", by: "kim", at: 1_700_000_000_000 }
      : null;
  devices = seededDevices();
  phoneRevoked = false;
  machine.used = mode.scenario === "s-machine-full" ? 9_300_000_000 : 2_400_000_000;
  machine.running = mode.scenario === "s-machine-busy" ? "reset" : "";
  apps.slack = { configured: false, bot: 1 };
  apps.signIn = undefined;
  apps.logins = [];
  apps.installed =
    mode.scenario === "s-apps"
      ? [
          {
            ...fromCatalog("app_00000000000000a1", CATALOG[2]!),
            accounts: [
              { id: "acc_work", label: "work", who: "ana@work.example", status: "connected" },
              { id: "acc_home", label: "home", who: "ana@example.com", status: "connected" },
            ],
          },
          {
            ...fromCatalog("app_00000000000000a2", CATALOG[3]!),
            accounts: [
              { id: "acc_notion", label: "", who: "ana@example.com", status: "disconnected" },
            ],
          },
          {
            id: "app_00000000000000a3",
            name: "everything",
            title: "everything",
            type: "command",
            line: "",
            site: "",
            signIn: "none",
            many: false,
            command: "npx -y @modelcontextprotocol/server-everything",
            url: "http://localhost:8700/mcp",
            accounts: [],
            tools: MCP_TOOLS.map((tool) => ({ ...tool })),
          },
        ]
      : [];
  // s-question: two workspaces besides the repository's, the older one with two things waiting.
  if (scenario === "s-question")
    workspaces.splice(
      0,
      workspaces.length,
      { id: "ws-trip", title: "Trip planning" },
      { id: "ws-taxes", title: "Taxes", pending: 2 },
    );
  // s-entry-held: one workspace, which a slow Worker has not opened yet (its Main is not known), for the picture of `/`
  // while it opens; scripts/app-shot.mjs waits for a live chat, so it is taken with `exact-build.mjs shot` directly.
  mode.primary = scenario === "s-entry-held" ? "hold" : "ok";
  if (scenario === "s-entry-held")
    workspaces.splice(0, workspaces.length, { id: "ws-a", title: "New workspace" });
  apps.forms =
    mode.scenario === "s-form" || mode.scenario === "s-question"
      ? [
          {
            id: "form_7",
            kind: "secret",
            conversationId: 1,
            label: "Linear API key",
            reason: "To file the issue you asked for",
            host: "api.linear.app",
            askedAt: 1_700_000_000_000,
          },
        ]
      : [];
}
selectScenario(process.env.SUPERAGENT_FIXTURE_SCENARIO ?? mode.scenario);
/** One image part of a message, as pi-ai's user content holds it. */
const image = (data: string = CHART, mimeType = "image/png") => ({
  type: "image",
  data,
  mimeType,
});
const user = (id: number, conversationId: number, content: string) => ({
  id,
  conversationId,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: stamp(id) }],
});
const message = (text: string, at = 2, used: typeof usage = usage) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage: used,
  stopReason: "stop",
  timestamp: stamp(at),
});
const assistant = (
  id: number,
  conversationId: number,
  text: string,
  used: typeof usage = usage,
) => ({
  id,
  conversationId,
  kind: "pi.assistant",
  model: [message(text, id, used)],
});
type Call = { id: string; name: string; arguments: Record<string, unknown> };
/** An assistant entry that calls tools: its text (maybe none), then the calls. */
const requesting = (id: number, text: string, calls: Call[], used: typeof usage = usage) => ({
  id,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    {
      ...message(text, id, used),
      stopReason: "toolUse",
      content: [
        ...(text === "" ? [] : [{ type: "text", text }]),
        ...calls.map((call) => ({ type: "toolCall", ...call })),
      ],
    },
  ],
});
/** The result of a tool call, with the diagnostics a tool reports (their rendered block ends the content). */
const resulting = (
  id: number,
  call: { id: string; name: string },
  text: string,
  extra: {
    isError?: boolean;
    details?: unknown;
    nestedCalls?: unknown;
    diagnostics?: { severity: string; code?: string; message: string }[];
  } = {},
) => ({
  id,
  conversationId: 1,
  kind: "pi.tool-result",
  model: [
    {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [
        { type: "text", text },
        ...(extra.diagnostics === undefined
          ? []
          : [{ type: "text", text: "<harness>\nrendered diagnostics\n</harness>" }]),
      ],
      isError: extra.isError ?? false,
      timestamp: stamp(id),
      ...(extra.details === undefined ? {} : { details: extra.details }),
      ...(extra.nestedCalls === undefined ? {} : { nestedCalls: extra.nestedCalls }),
    },
  ],
  data: { diagnostics: extra.diagnostics ?? [] },
});

type Data = {
  id: string;
  workspace: string;
  username: string;
  fromEntryId: number | undefined;
  entries: Map<number, number>;
  next: number;
  connection: number;
  /** Accepted and then saying nothing, never closing: the connection the network stopped delivering on. */
  silent: boolean;
  /** Opened with the fixture's token, the iPhone's: revoking that device closes it. */
  phone: boolean;
};
type Socket = Bun.ServerWebSocket<Data>;
const sockets = new Set<Socket>();
/** One frame out, unless the connection went silent: what a network that stops delivering does is drop frames, never close. */
const send = (socket: Socket, value: unknown): void => {
  if (socket.data.silent) return;
  socket.send(JSON.stringify(value));
};

/** A conversation's view as a socket sends it on connect or when the conversation is opened. */
let sendStage = 0;
const view = (socket: Socket, conversationId: number): unknown => {
  let entries: unknown[] =
    conversationId === 2
      ? [
          user(2, 2, "Question in the second conversation"),
          assistant(3, 2, "Answer in the second conversation"),
        ]
      : conversationId > 2
        ? []
        : [user(2, 1, "Hello agent"), assistant(3, 1, "Hello, I am here.")];
  // A conversation a fork made: the history up to its message, then the direction that opened it.
  const forked = forkedViews.get(conversationId);
  if (forked !== undefined) entries = forked;
  // A workspace just made: its Main has said nothing yet, and nobody has asked it anything.
  if (socket.data.id === "s-new" && conversationId === 1) entries = [];
  const docs: Record<string, unknown> = {};
  if (socket.data.id === "s-stream" && conversationId === 1) {
    entries = [user(2, 1, "Run the work")];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 0 },
      generation: { attempt: 1, message: message("Reading the change first.") },
    };
  }
  // A conversation whose paragraphs are one word each, so a double click selects exactly that word.
  if (socket.data.id === "s-select" && conversationId === 1) {
    entries = [
      user(2, 1, "Retry"),
      assistant(3, 1, "Deploy"),
      assistant(4, 1, "First words.\n\nSecond words."),
    ];
  }
  if (socket.data.id === "s-turn-edges" && conversationId === 1) {
    const read = { id: "partial", name: "read", arguments: { path: "notes.txt" } };
    const relay = { id: "sent", name: "work_item_message", arguments: { id: "12" } };
    const check = { id: "check", name: "work_items", arguments: {} };
    const tail = { id: "tail", name: "read", arguments: { path: "status.txt" } };
    entries = [
      requesting(2, "", [read]),
      resulting(3, read, "The earlier work."),
      user(4, 1, "Morning."),
      assistant(5, 1, "Morning.", spent),
      user(6, 1, "Scheduled instruction due now: Check the work"),
      {
        id: 7,
        conversationId: 1,
        kind: "pi.system",
        model: [
          { role: "system", content: "Current time: 2023-11-14T22:16Z.", timestamp: stamp(7) },
        ],
      },
      requesting(8, "", [check], spent),
      resulting(9, check, "Still working."),
      user(10, 1, "Tell the worker."),
      assistant(11, 1, "I will."),
      requesting(12, "", [relay]),
      resulting(13, relay, "Message sent."),
      user(14, 1, "Check status."),
      assistant(15, 1, "Let me check."),
      requesting(16, "", [tail]),
      resulting(17, tail, "Ready."),
    ];
    docs["pi.live"] = {
      runFailure: { taskId: 5, reason: "model_error", detail: "quota exceeded" },
    };
  }
  if (socket.data.id === "s-failed" && conversationId === 1) {
    docs["pi.live"] = {
      runFailure: { taskId: 5, reason: "model_error", detail: "quota exceeded" },
    };
  }
  if (isWorkHistory(socket.data.id) && conversationId === 6) {
    docs["pi.live"] = {
      runFailure: {
        taskId: 40,
        first: 39,
        reason: "model_error",
        detail: "an older model failure",
      },
    };
    entries = [
      {
        id: 41,
        conversationId,
        kind: "app.person-input",
        data: { author: "lena", text: "Please tidy the chat.", images: [], at: stamp(41) },
      },
    ];
    if (socket.data.id === "s-work-history")
      entries.push({
        id: 42,
        conversationId,
        kind: "app.work-item-failure",
        data: {
          message: "I could not set up the repository in my sandbox.",
          error: failedWorkError,
          at: stamp(42),
        },
      });
  }
  // s-work's held item: the main agent's hold, as the quiet machine line its control wrote in the conversation.
  if (socket.data.id === "s-work" && conversationId === 8) {
    entries = [
      {
        id: 2,
        conversationId,
        kind: "app.work-item-note",
        data: { text: "On hold for ada until the product design is settled.", at: stamp(2) },
      },
    ];
  }
  if (socket.data.id === "s-tools" && conversationId === 1) {
    entries = [
      user(2, 1, "Check the build"),
      requesting(3, "Let me look.", [{ id: "ok", name: "read", arguments: { path: "build.log" } }]),
      resulting(4, { id: "ok", name: "read" }, "Build passed.\n\nAll 12 suites green.", {
        details: { lines: 2 },
        nestedCalls: {
          calls: [{ id: "n1", name: "stat", status: "ok" }],
          complete: true,
        },
      }),
      requesting(5, "", [{ id: "bad", name: "deploy", arguments: { env: "prod" } }]),
      resulting(6, { id: "bad", name: "deploy" }, "Deploy refused", {
        isError: true,
        diagnostics: [{ severity: "warn", code: "quota", message: "Quota exceeded" }],
      }),
      requesting(7, "", [{ id: "gone", name: "lint", arguments: {} }]),
      resulting(8, { id: "orphan", name: "notify" }, "Sent."),
    ];
  }
  // The agent's own CI reads: a gh command and the wrapper over it, each with its own words in a capsule.
  if (socket.data.id === "s-gh" && conversationId === 1) {
    entries = [
      user(2, 1, "Is main green?"),
      requesting(3, "", [
        {
          id: "g1",
          name: "gh",
          arguments: { command: "gh api /repos/acme/web/commits/main/check-runs" },
        },
        { id: "c1", name: "ci_runs", arguments: { ref: "main" } },
      ]),
      resulting(4, { id: "g1", name: "gh" }, "main is green: 4 checks passed."),
      resulting(
        5,
        { id: "c1", name: "ci_runs" },
        "Workflow runs for main (3a2a0b6):\n- CI completed, success.",
      ),
    ];
  }
  if (socket.data.id === "s-toolrun" && conversationId === 1) {
    entries = [
      user(2, 1, "Run the checks"),
      requesting(3, "", [
        { id: "run", name: "shell", arguments: { cmd: "make test" } },
        { id: "wait", name: "shell", arguments: { cmd: "make lint" } },
        { id: "end", name: "read", arguments: { path: "a.txt" } },
      ]),
    ];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 1 },
      tools: [
        {
          callId: "run",
          name: "shell",
          status: "running",
          taskId: 8,
          output: "compiling",
          details: { pid: 7 },
        },
        { callId: "end", name: "read", status: "done", taskId: 9, output: "contents" },
      ],
    };
  }
  if (socket.data.id === "s-kinds" && conversationId === 1) {
    entries = [
      user(2, 1, "First paragraph\n\nSecond paragraph"),
      assistant(3, 1, "Hello."),
      {
        id: 4,
        conversationId: 1,
        kind: "pi.system",
        model: [
          {
            role: "system",
            content: "Rules",
            sections: { notes: "Be brief" },
            timestamp: stamp(4),
          },
        ],
      },
      user(5, 1, "Scheduled instruction due now: Water the plants"),
      {
        id: 6,
        conversationId: 1,
        kind: "pi.compaction",
        head: 6,
        model: [
          { role: "user", content: "<summary>\nEarlier work.\n</summary>", timestamp: stamp(6) },
        ],
        data: { reason: "threshold" },
      },
      { id: 7, conversationId: 1, kind: "pi.reset", head: 7 },
      { id: 8, conversationId: 1, kind: "app.custom", data: { a: 1 } },
      { id: 9, conversationId: 1, kind: "app.bare" },
      {
        id: 10,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            ...message("", 10),
            content: [],
            stopReason: "error",
            errorMessage: "The model failed",
          },
        ],
      },
    ];
  }
  if (socket.data.id === "s-fork" && conversationId === 4) {
    // #7 forked from a message of #3: the history up to that message, then the fork's own work.
    entries = [
      user(2, 4, "Fix the billing bug by retrying the charge."),
      assistant(3, 4, "I retried the charge in the webhook handler."),
    ];
  }
  if (socket.data.id === "s-rich-reply" && conversationId === 1)
    entries = [
      user(2, 1, "Compare three note-taking apps, then show me the files."),
      assistant(
        3,
        1,
        [
          "## Three ways to take notes[^source]\n[^source]: https://example.com/compatibility\n\nThe **offline** choice depends on your workflow. See [the guide][^docs] or [closing bracket \\] syntax](https://example.com/regex).",
          "| App | Price | Offline use | Export |\n| --- | --- | --- | --- |\n| **Obsidian** | Free | Local files | Markdown |\n| [Notion][^notion] | Free tier | Selected pages | Markdown and CSV |\n| Evernote | Free tier | Varies by plan | ENEX and HTML |",
          "```python\nprint('first line')\n\nprint('last line')\n```",
          `![Comparison chart](http://127.0.0.1:${PORT}/qa/chart.png)`,
          `[Quick demo](http://127.0.0.1:${PORT}/qa/demo.mp4)`,
          `[Listen to the notes](http://127.0.0.1:${PORT}/qa/notes.mp3)`,
          `[Download the report](http://127.0.0.1:${PORT}/qa/report.pdf)`,
          "![Vendor diagram](https://media.example.com/vendor.png)",
          'Write `[^source]` to cite a note. See [`[` operator][^docs] and [`]` operator][^docs] plus [title](https://example.com/title "What does ( mean?"). Another source[^example]. Search [backslash](https://example.com/search?q=foo\\\\.bar).',
          "[Markdown formatting guide](https://example.com/markdown)",
          "[Remote recording](https://media.example.com/interview.mp3)",
          "[Diagram on GitHub](https://github.com/acme/docs/blob/main/diagram.png)",
          "The **comparison chart** below shows the trade-offs.\n![Chart with an adjacent caption](/qa/chart.png) >50% of respondents chose Obsidian.\n_Use the chart to choose._ Use `color:\n#336699` for the original palette. See [the release notes for\n2. March](https://example.com/releases). See [patterns for\nlogs: **`\\[warn\\]\n\\[error\\]`**](https://example.com/logs). See [www.example.com`/api\n  /v2`](https://example.com/api).",
          "![First view](/qa/chart.png) ![Second view](https://media.example.com/second.png)",
          "Leave the code span `![literal](/qa/chart.png)` as text.",
          "1. Review ![The chart in the checklist](/qa/chart.png) before choosing.\n2. Compare the limits.",
          "[^notion]: https://notion.so\n[^docs]: https://example.com/notes-guide\n[^example]: https://example.com/second-source\n[^example]: https://example.com/repeated",
        ].join("\n\n"),
      ),
    ];
  if (socket.data.id === "s-said" && conversationId === 1)
    entries = [
      user(2, 1, "[kim]\nWhere is the deploy?"),
      assistant(3, 1, "**Deployed** to [staging](https://staging.example), see the _notes_."),
    ];
  if (socket.data.id === "s-said" && conversationId === 2)
    entries = [
      user(2, 2, "[kim]\nDraft the release notes"),
      assistant(3, 2, "## Release notes\n- `v2` is ready: **fixes** and features."),
    ];
  if (socket.data.id === "s-group-chat" && conversationId === 41) {
    const posted = (id: number, from: number, name: string, picture: string, text: string) => ({
      id,
      conversationId,
      kind: "app.bot-post",
      data: { from, name, picture, text, at: stamp(id) },
    });
    entries = [
      {
        id: 2,
        conversationId,
        kind: "app.person-input",
        data: { author: "kim", text: "Plan the launch post.", images: [], at: stamp(2) },
      },
      posted(
        3,
        40,
        "Researcher",
        "🔭",
        "Three sources found: the changelog, the beta notes and the pricing page.",
      ),
      posted(4, 1, "Main", "🤖", "I will draft from those and share it here."),
    ];
  }
  if (socket.data.id === "s-group-member" && conversationId === 1) {
    const relayed = "[group Launch · id 41 · hop 1] kim:\nPlan the launch post.";
    entries = [
      user(2, 1, "[kim]\nMorning."),
      assistant(3, 1, "Morning, kim."),
      {
        id: 4,
        conversationId: 1,
        kind: "app.group-relay",
        data: { group: 41, hop: 1, from: "kim", text: "Plan the launch post." },
        model: [{ role: "user", content: relayed, timestamp: stamp(4) }],
      },
      assistant(5, 1, "Posted my plan in the group."),
      user(6, 1, "[kim]\nAnything new?"),
      assistant(7, 1, "Nothing since this morning."),
    ];
  }
  if (socket.data.id === "s-group-triggers" && conversationId === 1) {
    // Two of the group's turns each made a trigger: the cards stay in Main's own chat, and the group's words and the
    // other calls beside them do not.
    const relay = (id: number, hop: number, text: string) => ({
      id,
      conversationId: 1,
      kind: "app.group-relay",
      data: { group: 41, hop, from: "kim", text },
      model: [
        {
          role: "user",
          content: `[group Launch · id 41 · hop ${hop}] kim:\n${text}`,
          timestamp: stamp(id),
        },
      ],
    });
    const made = (id: number, call: string, name: string, key: string) =>
      resulting(id, { id: call, name: "create_trigger" }, `Made trigger ${name}.`, {
        details: {
          id: name,
          url: `https://agent.example/api/hooks/${name}`,
          key,
          emailAlias: "",
          email: "",
          instruction: "Post the deploy",
        },
      });
    entries = [
      user(2, 1, "[kim]\nMorning."),
      assistant(3, 1, "Morning, kim."),
      relay(4, 1, "Make a webhook for staging deploys."),
      requesting(5, "Making the staging webhook for Launch.", [
        { id: "t1", name: "create_trigger", arguments: { instruction: "Post the deploy" } },
        { id: "r1", name: "read", arguments: { path: "deploy.md" } },
      ]),
      made(6, "t1", "1-staging", "pst_staging"),
      resulting(7, { id: "r1", name: "read" }, "Deploys go out at noon."),
      assistant(8, 1, "Posted the staging webhook in Launch."),
      relay(9, 2, "And one for production."),
      requesting(10, "", [
        { id: "t2", name: "create_trigger", arguments: { instruction: "Post the deploy" } },
      ]),
      made(11, "t2", "1-production", "pst_production"),
      assistant(12, 1, "Posted the production webhook in Launch."),
    ];
  }
  if (socket.data.id === "s-script-image" && conversationId === 1) {
    const script = {
      id: "s1",
      name: "codemode",
      arguments: { code: "image(await tools.browser_screenshot({}));" },
    };
    const ran = resulting(3, script, "Script completed");
    entries = [
      user(2, 1, "[kim]\nShow me the page in a script."),
      requesting(3, "", [script]),
      {
        ...ran,
        id: 4,
        model: [{ ...ran.model[0]!, content: [...ran.model[0]!.content, image()] }],
      },
      assistant(5, 1, "The screenshot is above."),
    ];
  }
  if (socket.data.id === "s-people" && conversationId === 1) {
    // Prompts the host attributes to a speaker, and a message handed to a work item's worker.
    entries = [
      user(2, 1, "[kim]\nPlease pass the dependency bump on."),
      user(3, 1, "[lena]\nI can take the review after lunch."),
      requesting(4, "Passing it on.", [
        { id: "m1", name: "work_item_message", arguments: { id: "20", message: "Bump it" } },
      ]),
      resulting(5, { id: "m1", name: "work_item_message" }, "Queued."),
      // A message the tool refused: the subagent had already finished.
      requesting(6, "Telling the subagent.", [
        { id: "m2", name: "subagent_message", arguments: { id: "gone", message: "Stop" } },
      ]),
      resulting(7, { id: "m2", name: "subagent_message" }, "No running subagent named gone", {
        isError: true,
      }),
    ];
  }
  if (socket.data.id === "s-nudge" && conversationId === 1) {
    // A turn the model first ended with nothing to show: the host nudged it, as a user message, and it answered.
    entries = [
      user(2, 1, "[kim]\nWhat does the plan say?"),
      assistant(3, 1, ""),
      {
        id: 4,
        conversationId: 1,
        kind: "pi.user",
        model: [{ role: "user", content: EMPTY_ANSWER_NUDGE, timestamp: stamp(4) }],
      },
      assistant(5, 1, "The plan ships the retry on Friday."),
    ];
  }
  if (["s-chat-connect", "s-chat-connect-token"].includes(socket.data.id) && conversationId === 1) {
    const token = socket.data.id === "s-chat-connect-token";
    const app = token ? "slack" : "linear";
    const title = token ? "Slack" : "Linear";
    entries = [
      user(2, 1, token ? "Find the update in Slack." : "Find the issue in Linear."),
      requesting(3, "", [{ id: "app1", name: "request_app", arguments: { app } }]),
      resulting(4, { id: "app1", name: "request_app" }, `Offered ${title} setup in chat.`, {
        details: {
          app,
          title,
          line: token ? "Read channels and post messages" : "Manage issues and projects",
        },
      }),
      assistant(
        5,
        1,
        token
          ? "Connect Slack so I can look for the update."
          : "Connect Linear so I can look for the issue.",
      ),
    ];
  }
  if (socket.data.id === "s-embed" && conversationId === 1) {
    // Main published an embedded page: the result's details name it, and the Library holds it as embedded.
    entries = [
      user(2, 1, "[kim]\nMake me a launch checklist I can tick off here."),
      requesting(3, "", [
        {
          id: "e1",
          name: "publish_page",
          arguments: { title: EMBEDDED_PAGE.title, path: "checklist", embed: true },
        },
      ]),
      resulting(
        4,
        { id: "e1", name: "publish_page" },
        'Published the page "Launch checklist" as p50, from /home/user/checklist (1 file).',
        {
          details: {
            id: EMBEDDED_PAGE.id,
            kind: "page",
            title: EMBEDDED_PAGE.title,
            files: 1,
            bytes: 512,
            updated: false,
            embed: true,
          },
        },
      ),
      assistant(5, 1, "Here it is. Press a step's button when it is done."),
      // A later turn shows a second page, drawn once the Library holds it (POST /test/publish {"id": "p51"}).
      user(6, 1, "[kim]\nDraft the release notes for me to approve here."),
      requesting(7, "", [
        {
          id: "e2",
          name: "publish_page",
          arguments: { title: RELEASE_NOTES_PAGE.title, path: "notes", embed: true },
        },
      ]),
      resulting(
        8,
        { id: "e2", name: "publish_page" },
        'Published the page "Release notes" as p51, from /home/user/notes (1 file).',
        {
          details: {
            id: RELEASE_NOTES_PAGE.id,
            kind: "page",
            title: RELEASE_NOTES_PAGE.title,
            files: 1,
            bytes: 512,
            updated: false,
            embed: true,
          },
        },
      ),
      assistant(9, 1, "The notes are ready to approve."),
    ];
  }
  if (socket.data.id === "s-trigger" && conversationId === 1) {
    // The bot made an event trigger: the model read the URL, and the key is in the result's details alone.
    const url = "https://agent.example/api/hooks/1-0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    entries = [
      user(2, 1, "[kim]\nWhen Sentry reports a new issue, triage it here."),
      requesting(3, "", [
        {
          id: "t1",
          name: "create_trigger",
          arguments: { instruction: "Triage the new Sentry issue" },
        },
      ]),
      resulting(
        4,
        { id: "t1", name: "create_trigger" },
        `Made trigger 1-0a1b. A sender POSTs to ${url} with the header "Authorization: Bearer <key>".`,
        {
          details: {
            id: "1-0a1b2c3d4e5f60718293a4b5c6d7e8f9",
            url,
            key: TRIGGER_KEY,
            emailAlias: TRIGGER_EMAIL_ALIAS,
            email: `kim+${TRIGGER_EMAIL_ALIAS}@mail.example`,
            instruction: "Triage the new Sentry issue",
          },
        },
      ),
      assistant(5, 1, "Point Sentry's webhook at the URL, and copy the key from the card."),
    ];
  }
  if ((socket.data.id === "s-computer" || socket.data.id === "s-details") && conversationId === 1) {
    // The bot hands the person the browser's screen for a sign-in it cannot do, and says so.
    entries = [
      user(2, 1, "[kim]\nBook a table at Nopa for Friday."),
      requesting(3, "", [
        { id: "b1", name: "browser_take_over", arguments: { reason: "Sign in to OpenTable" } },
      ]),
      resulting(
        4,
        { id: "b1", name: "browser_take_over" },
        "Give the person this link to the browser's screen: https://agent.example/api/computer/",
      ),
      assistant(5, 1, "Sign in to OpenTable on the browser's screen, then tell me."),
    ];
  }
  if (socket.data.id === "s-notes" && conversationId === 1) {
    // What no person said: the time note the host adds for the model, and a report from a work item's worker.
    entries = [
      user(2, 1, "[kim]\nIs the disk fix in?"),
      {
        id: 3,
        conversationId: 1,
        kind: "pi.system",
        model: [
          { role: "system", content: "Current time: 2023-11-14T22:16Z.", timestamp: stamp(3) },
        ],
      },
      assistant(4, 1, "The worker is on it."),
      user(
        5,
        1,
        '[work item #12 "Free the runner\'s disk"] ready for review: https://github.com/acme/web/pull/35',
      ),
      assistant(6, 1, "Pull request #35 is ready for your review."),
      user(
        7,
        1,
        '[work item #5 "README lacks a usage line"] failed: git push failed: Push rejected because it was not a simple fast-forward.',
      ),
    ];
  }
  if (socket.data.id === "s-shot" && conversationId === 1) {
    // The sketch's main chat: a person's question, a failed tool, a relay to a worker, a teammate, then a proposal.
    entries = [
      user(2, 1, "[kim]\nWhy did the deploy job run out of disk, and can you get it fixed?"),
      requesting(3, "I'll start with what the runner had free when the export began.", [
        { id: "a1", name: "shell", arguments: { cmd: "gh run view 4127" } },
        { id: "a2", name: "read", arguments: { path: ".github/workflows/deploy.yml" } },
      ]),
      resulting(4, { id: "a1", name: "shell" }, "the run has expired", { isError: true }),
      resulting(5, { id: "a2", name: "read" }, "name: deploy"),
      assistant(
        6,
        1,
        "**What happened**\n\nThe sandbox image export needs about 9 GB. The runner starts with 14 GB free, and two earlier layers were still cached, so the export step in `deploy.yml` ran out of room.",
      ),
      requesting(7, "", [
        {
          id: "m1",
          name: "work_item_message",
          arguments: { id: "12", message: "Free the runner's disk" },
        },
      ]),
      resulting(8, { id: "m1", name: "work_item_message" }, "Queued."),
      user(9, 1, "[lena]\nI can take the review after lunch."),
      assistant(
        10,
        1,
        "The worker has the fix and has opened pull request #35. Issue #17 proposes one more change, and it needs your go-ahead.",
      ),
    ];
  }
  if (socket.data.id === "s-shot" && conversationId === 2) {
    entries = [
      user(2, 2, "Free space before the image export, then run the deploy again to confirm."),
      requesting(3, "I'll free space before the export, then run the deploy again.", [
        { id: "w1", name: "shell", arguments: { cmd: "df -h /var/lib/docker" } },
        { id: "w2", name: "edit", arguments: { path: ".github/workflows/deploy.yml" } },
        { id: "w3", name: "shell", arguments: { cmd: "gh workflow run deploy" } },
        { id: "w4", name: "shell", arguments: { cmd: "gh pr create" } },
      ]),
      resulting(4, { id: "w1", name: "shell" }, "overlay 72G 61G 11G 85%"),
      resulting(5, { id: "w2", name: "edit" }, "+9 -1"),
      resulting(6, { id: "w3", name: "shell" }, "the workflow is disabled on this branch", {
        isError: true,
      }),
      resulting(7, { id: "w4", name: "shell" }, "https://github.com/acme/web/pull/35"),
      assistant(
        8,
        2,
        "The export now starts with 25 GB free. The pull request is open and its checks pass.",
      ),
    ];
  }
  if (socket.data.id === "s-dupe" && conversationId === 1) {
    // The model chooses call ids, and may repeat one within an entry.
    entries = [
      user(2, 1, "Look twice"),
      requesting(3, "Reading both.", [
        { id: "same", name: "read", arguments: { path: "a.txt" } },
        { id: "same", name: "read", arguments: { path: "b.txt" } },
      ]),
    ];
  }
  if (socket.data.id === "s-laptop" && conversationId === 1) {
    // The bot checked the person's own sign-in on their laptop and the repository on the cloud computer (ADR 0003).
    const local = {
      id: "local",
      name: "laptop_bash",
      arguments: { machine: "ada-mbp", command: "gh auth status" },
    };
    const cloud = { id: "cloud", name: "bash", arguments: { command: "git status" } };
    entries = [
      user(2, 1, "Am I signed in to GitHub on my laptop?"),
      requesting(3, "Checking both.", [local, cloud]),
      resulting(4, local, "Logged in to github.com as ada"),
      resulting(5, cloud, "On branch main"),
      assistant(6, 1, "Yes: your laptop is signed in to GitHub as ada."),
    ];
  }
  if (socket.data.id === "s-group" && conversationId === 1) {
    // Two requests in a row, so the transcript draws one group: nine calls, more than it opens at once.
    const reads = (ids: string[]): Call[] =>
      ids.map((id) => ({ id, name: "read", arguments: { path: `${id}.txt` } }));
    const first = reads(["a", "b", "c"]);
    const second = reads(["d", "e", "f", "g", "h", "i"]);
    entries = [
      user(2, 1, "Check everything"),
      requesting(3, "Reading the tree.", first),
      ...first.map((call, index) => resulting(4 + index, call, `contents of ${call.id}`)),
      requesting(7, "Now the checks.", second),
      ...second.map((call, index) => resulting(8 + index, call, `contents of ${call.id}`)),
    ];
  }
  if (socket.data.id === "s-split" && conversationId === 1) {
    // The assistant's own words between two calls: each call is drawn at its own place.
    entries = [
      user(2, 1, "Check both files"),
      requesting(3, "Reading the first.", [
        { id: "one", name: "read", arguments: { path: "one.txt" } },
      ]),
      resulting(4, { id: "one", name: "read" }, "one is fine"),
      assistant(5, 1, "The first file is fine."),
      requesting(6, "", [{ id: "two", name: "read", arguments: { path: "two.txt" } }]),
      resulting(7, { id: "two", name: "read" }, "two is fine"),
    ];
  }
  // A turn that replied (src/reply.ts): the person reads the reply, while the bot's notes and the words it ended the
  // turn with fold away, and its steps stay as the turn's work.
  // s-reply-notes and s-reply-streaming: the same turn still running after its reply. Its next words are notes, which
  // stream nowhere; a second reply the model is writing streams as the bot's message.
  const replying = ["s-reply", "s-reply-notes", "s-reply-streaming"].includes(socket.data.id);
  if (replying && conversationId === 1) {
    entries = [
      user(2, 1, "Check the build"),
      requesting(3, "Let me look at the log first.", [
        { id: "log", name: "read", arguments: { path: "build.log" } },
      ]),
      resulting(4, { id: "log", name: "read" }, "Build passed.\n\nAll 12 suites green."),
      requesting(5, "The log says green; telling them.", [
        {
          id: "say",
          name: "reply",
          arguments: { message: "The build is green: all 12 suites pass." },
        },
      ]),
      {
        id: 6,
        conversationId,
        kind: "app.bot-post",
        data: {
          from: 1,
          name: "Main",
          picture: "🤖",
          text: "The build is green: all 12 suites pass.",
          at: stamp(6),
        },
      },
      resulting(7, { id: "say", name: "reply" }, "Sent."),
    ];
    const run = { taskId: 9, inputs: [2], turns: 2, first: 3 };
    if (socket.data.id === "s-reply") entries.push(assistant(8, 1, "Replied with the result."));
    if (socket.data.id === "s-reply-notes")
      docs["pi.live"] = {
        run,
        generation: { attempt: 1, message: message("Recording the result.") },
      };
    if (socket.data.id === "s-reply-streaming")
      docs["pi.live"] = {
        run,
        generation: {
          attempt: 1,
          message: {
            ...message("One more note to myself."),
            content: [
              { type: "text", text: "One more note to myself." },
              {
                type: "toolCall",
                id: "more",
                name: "reply",
                arguments: { message: "One more thing: the deploy" },
              },
            ],
          },
        },
      };
  }
  if (socket.data.id === "s-turn" && conversationId === 1) {
    // One turn, two replies, and a reply that cost something: the price belongs to the whole turn and waits folded
    // behind its footer, while the line above says only how long the turn took.
    entries = [
      user(2, 1, "Ship the release notes"),
      requesting(
        3,
        "Drafting them now.",
        [{ id: "log", name: "read", arguments: { path: "CHANGELOG.md" } }],
        spent,
      ),
      resulting(4, { id: "log", name: "read" }, "127 lines of changes."),
      assistant(5, 1, "The draft is ready for a read.", spent),
    ];
  }
  if (socket.data.id === "s-zone" && conversationId === 1) {
    // Three instants told by the zone of the viewer: one before the 2023 US clocks went back (PDT), one after (PST), one
    // just past midnight UTC of the day after.
    const at = (entry: { model: { timestamp: number }[] }, timestamp: number) => ({
      ...entry,
      model: [{ ...entry.model[0], timestamp }],
    });
    entries = [
      at(user(2, 1, "Before the change"), 1_699_128_000_000),
      at(assistant(3, 1, "After the change"), 1_700_000_100_000),
      at(user(4, 1, "Past midnight"), 1_700_007_000_000),
    ];
  }
  if (socket.data.id === "s-quote" && conversationId === 1) {
    // A person answers the agent's long reply by quoting it and quotes a teammate's message too; one request already
    // carries the marked excerpt a reply stores, as the Worker keeps it.
    entries = [
      user(2, 1, "[kim]\nWhy did the deploy job run out of room?"),
      assistant(
        3,
        1,
        "The image export needs about 9 GB, and the runner starts with 14 GB free, but two earlier layers were still cached, so the export step in deploy.yml ran out of room and the job failed with exit code 137.\nThe fix is a cleanup step before the export.",
      ),
      user(4, 1, "[lena]\nI can take the review after lunch."),
      user(
        5,
        1,
        "[kim]\n> Quoted from Agent: The image export needs about 9 GB, and the runner starts with 14 GB free, but two earlier layers were still cached, so the export step in deploy.yml ran out of room and the job failed with exit code…\n\nI'll add the cleanup step before the export.",
      ),
    ];
  }
  if (socket.data.id === "s-images" && conversationId === 1) {
    // A person's message that carries a picture, and a request queued behind a running turn that carries one.
    entries = [
      user(2, 1, [{ type: "text", text: "[kim]\nWhy does the chart end flat?" }, image()]),
      assistant(3, 1, "The last two days have no data, so the line ends flat."),
    ];
    docs["pi.live"] = { run: { taskId: 5, inputs: [2], turns: 0 } };
    docs["pi.inbox"] = {
      items: [
        {
          id: 7,
          mode: "followUp",
          content: [{ type: "text", text: "And this chart?" }, image()],
        },
        { id: 8, mode: "write", content: "context only" },
      ],
    };
  }
  if (socket.data.id === "s-queue" && conversationId === 1) {
    entries = [user(2, 1, "Run the work")];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 0 },
      generation: {
        attempt: 2,
        message: message("Thinking"),
        retry: { at: stamp(3), error: "rate limited" },
      },
    };
    docs["pi.inbox"] = {
      items: [
        { id: 7, mode: "followUp", content: "And tell me when #38 is ready.\n\nThanks" },
        { id: 8, mode: "steer", content: [{ type: "text", text: "Faster" }, { type: "image" }] },
        { id: 9, mode: "write", content: "context only" },
      ],
    };
  }
  // s-send stages one sent message: 1 queued behind a run, 2 started with no text yet, 3 streaming, 4 committed.
  if (socket.data.id === "s-send" && conversationId === 1 && sendStage > 0) {
    const run = { taskId: 5, inputs: [2], turns: 0 };
    if (sendStage === 1) {
      docs["pi.live"] = { run, generation: { attempt: 1, message: message("") } };
      docs["pi.inbox"] = { items: [{ id: 7, mode: "followUp", content: "Hello there" }] };
    } else {
      entries = [...entries, user(4, 1, "Hello there")];
      if (sendStage === 2)
        docs["pi.live"] = { run, generation: { attempt: 1, message: message("") } };
      if (sendStage === 3)
        docs["pi.live"] = { run, generation: { attempt: 1, message: message("Looking into it") } };
      if (sendStage === 4) entries = [...entries, assistant(5, 1, "Looking into it. All good.")];
    }
  }
  let before: number | undefined;
  if (socket.data.id === "s-silent" && conversationId === 1) {
    // A scheduled check that held its silence: its run's rows are the record, the run ends by tool with no chat
    // message, and the same words answering a person stay a message.
    const look = { id: "read", name: "work_items", arguments: {} };
    const quiet = { id: "quiet", name: "nothing_to_report", arguments: {} };
    entries = [
      user(2, 1, "Scheduled instruction due now: Check whether item c1 finished or failed"),
      requesting(3, "", [look]),
      resulting(4, look, "c1 is running its checks."),
      requesting(5, "", [quiet]),
      resulting(6, quiet, "The scheduled instruction is complete; the person is told nothing."),
      user(7, 1, "What did the last check say?"),
      assistant(8, 1, "Nothing to report."),
    ];
  }
  if (socket.data.id === "s-resume" && conversationId === 1) {
    if (socket.data.connection === 1) {
      entries = range(2, 3);
    } else if (socket.data.fromEntryId === 4) {
      // A reconnect whose two missed entries fit in Durable's watch window.
      entries = range(4, 5);
      before = 3;
    } else {
      entries = range(2, 5);
      docs["pi.live"] = {
        runFailure: { taskId: 5, reason: "faulted", detail: "No resume bound was sent" },
      };
    }
  }
  if (
    (socket.data.id === "s-history" || socket.data.id === "s-page-lost") &&
    conversationId === 1
  ) {
    entries = range(20, 21);
    before = 19;
  }
  if (socket.data.id === "s-deep-history" && conversationId === 1) {
    entries = range(124, 125);
    before = 123;
  }
  if (socket.data.id === "s-grouped-partial" && conversationId === 1) {
    entries =
      socket.data.connection === 1
        ? range(10, 11)
        : [
            user(20, 1, "Check everything"),
            requesting(21, "Inspecting first.", [
              { id: "c1", name: "read", arguments: { path: "x.ts" } },
            ]),
            resulting(22, { id: "c1", name: "read" }, "ok"),
            requesting(23, "Found the needle.", [
              { id: "c2", name: "read", arguments: { path: "y.ts" } },
            ]),
            resulting(24, { id: "c2", name: "read" }, "done"),
          ];
    before = socket.data.connection === 1 ? 9 : 19;
  }
  if (socket.data.id === "s-gap" && conversationId === 1) {
    entries = socket.data.connection === 1 ? range(2, 3) : range(20, 21);
    before = socket.data.connection === 1 ? undefined : 19;
  }
  // A worker's model as production names it: long enough to need the composer foot's ellipsis.
  if (socket.data.id === "s-shot" && conversationId === 2) {
    docs["pi.agent"] = {
      model: { provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash-1017" },
      thinkingLevel: "high",
    };
  }
  socket.data.entries.set(conversationId, entries.length);
  return {
    conversation: { id: conversationId },
    entries,
    ...(before === undefined ? {} : { before }),
    docs,
  };
};

/** The entries of session s-history and s-gap, whose older ones a client pages in: 2 to 21, alternating. */
const stored = (id: number): unknown =>
  id % 2 === 0 ? user(id, 1, `Question ${id}`) : assistant(id, 1, `Answer ${id}`);
const range = (from: number, to: number): unknown[] =>
  Array.from({ length: to - from + 1 }, (_, index) => stored(from + index));

const owned = (ids: number[]): { id: number; owner?: { conversationId: number } }[] =>
  ids.map((each) => (each === 1 ? { id: 1 } : { id: each, owner: { conversationId: 1 } }));

/**
 * The session's conversations as the Worker lists them: the main one, the bots a person made (`botsOf`), and the
 * others each owned by a task of it. A session with the activity graph lists the conversations its tasks work in (5
 * to 9), as the Worker does.
 */
type ConversationRow = {
  id: number;
  owner?: { conversationId: number };
  title?: string;
  picture?: string;
};

/** The bots a scenario keeps besides Main, by conversation: chats a person made, each with the name it carries. */
const botsOf = (id: string): Readonly<Record<number, string>> =>
  id === "s-activity" || id === "s-busy"
    ? { 5: "Fix login redirect", 7: "Tidy the docs", 8: "Rate limit", 9: "Bump the dependencies" }
    : id === "s-shot"
      ? { 2: "Free the runner's disk" }
      : id === "s-multi"
        ? { 2: "Answer the second question" }
        : id === "s-said"
          ? { 2: "Release notes" }
          : {};

const conversationsOf = (id: string): ConversationRow[] => {
  // A busy session's six pieces of work: four bots' conversations, a subagent's, and the one a second subagent takes
  // at the last step.
  const ids =
    id === "s-busy"
      ? [1, 5, 6, 7, 8, 9, 10]
      : id === "s-work" || isWorkHistory(id) || id === "s-shot"
        ? [1, 2, 3, 4, 5, 6, 7, 8, 9]
        : id === "s-activity"
          ? [1, 5, 6, 7, 8, 9]
          : id === "s-fork"
            ? [1, 2, 4]
            : ["s-multi", "s-quiet", "s-people", "s-said"].includes(id)
              ? [1, 2]
              : [1];
  const bots = botsOf(id);
  // A conversation a fork made is listed with the name its first request gave it, as the Worker lists one.
  return [
    ...owned(ids).map((row) =>
      bots[row.id] === undefined
        ? row
        : { id: row.id, title: bots[row.id], picture: defaultBotPicture(row.id) },
    ),
    ...[...forkedConversations].map(([forked, fork]) => ({
      id: forked,
      owner: { conversationId: 1 },
      title: fork.title,
    })),
  ];
};

const failedWorkError = "The sandbox ran out of disk before the branch was pushed.";
const isWorkHistory = (id: string): boolean => id === "s-work-history" || id === "s-work-preparing";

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
/** The last approval.decide a client sent, and the calls answered in this test. */
let lastDecided: { taskId: number; decision: string; body?: string } | undefined;
const decidedTasks = new Set<number>();
/** The workspace's Auto Review and its rules, as the Worker keeps them; every scenario starts with it on and none. */
const approvalRules = {
  autoReview: true,
  next: 0,
  rules: [] as {
    id: string;
    effect: "ask" | "allow";
    when: string;
    tool: string;
    operation?: string;
  }[],
};

const GATE = {
  status: "sleeping",
  phase: "call",
  signals: [{ signal: "app.approval", key: "decision" }],
};

/**
 * s-approvals' two parked calls, without the ones a person answered; s-chats and s-long-repo hold only the first, so
 * Needs you holds one card.
 */
const approvalGraph = (calls: readonly number[] = [31, 32]): unknown => ({
  tasks: Object.fromEntries(
    [
      task(30, "pi.generation", 1, {
        background: false,
        state: { status: "waiting", phase: "tools", on: [...calls], policy: "allSettled" },
      }),
      task(31, "pi.tool", 1, {
        background: false,
        owner: 30,
        state: GATE,
        approval: {
          kind: "message",
          action: "gh pr comment",
          target: "#12",
          title: "Comment on pull request #12",
          inputs: [
            {
              label: "Message",
              value: "Thanks for the review, the retry now covers the deploy step.",
            },
            {
              label: "Command",
              value:
                'gh pr comment 12 --body "Thanks for the review, the retry now covers the deploy step."',
            },
          ],
          tool: "bash",
          offerAlways: true,
        },
      }),
      task(32, "pi.tool", 1, {
        background: false,
        owner: 30,
        state: { ...GATE, until: 1_700_003_600_000 },
        approval: {
          kind: "message",
          action: "post_message",
          target: "#releases",
          title: "Post in #releases",
          inputs: [{ label: "Channel", value: "#releases" }],
          body: { field: "text", label: "Message", text: "Version 2.4 is out: faster deploys." },
          tool: "post_message",
          expiresAt: 1_700_003_600_000,
          offerAlways: true,
        },
      }),
    ]
      .map((each) => ({ each, id: (each as { id: number }).id }))
      .filter(({ id }) => (id === 30 || calls.includes(id)) && !decidedTasks.has(id))
      .map(({ each, id }) => [String(id), each]),
  ),
});

/** s-question's question, which the bot of the main conversation asked with `ask`, until the person answers it. */
const questionGraph = (): unknown => ({
  tasks: Object.fromEntries(
    decidedTasks.has(35)
      ? []
      : [
          [
            "34",
            task(34, "pi.generation", 1, {
              background: false,
              state: { status: "waiting", phase: "tools", on: [35], policy: "allSettled" },
            }),
          ],
          [
            "35",
            task(35, "pi.tool", 1, {
              background: false,
              owner: 34,
              state: GATE,
              approval: {
                kind: "question",
                action: "ask",
                title:
                  "Which branch should the release notes go to: main, or release/2.4 so they ship with the patch?",
                inputs: [],
                body: { field: "answer", label: "Your answer", text: "" },
                tool: "ask",
                offerAlways: false,
              },
            }),
          ],
        ],
  ),
});

/** s-extension's two extensions waiting for the person's approval, without the ones they answered. */
const extensionGraph = (): unknown => {
  const waiting = [37, 38].filter((id) => !decidedTasks.has(id));
  return {
    tasks: Object.fromEntries([
      [
        "36",
        task(36, "pi.generation", 1, {
          background: false,
          state: { status: "waiting", phase: "tools", on: waiting, policy: "allSettled" },
        }),
      ],
      ...(waiting.includes(37)
        ? [
            [
              "37",
              task(37, "pi.tool", 1, {
                background: false,
                owner: 36,
                state: GATE,
                approval: {
                  kind: "extension",
                  action: "load_extension",
                  target: "extensions/standup.js",
                  title: "Load the extension standup",
                  inputs: [
                    {
                      label: "Tools",
                      value: "standup_notes: Yesterday's merged pull requests, as standup notes",
                    },
                  ],
                  code: {
                    text: [
                      "export const tools = [",
                      "  {",
                      '    name: "notes",',
                      '    description: "Yesterday\'s merged pull requests, as standup notes",',
                      '    parameters: { type: "object", properties: {} },',
                      "    async execute(_args, { tools }) {",
                      "      const list = await tools.bash({",
                      '        command: "gh pr list --state merged --search merged:>=yesterday --json title",',
                      "      });",
                      '      return JSON.parse(list).map((pr) => `- ${pr.title}`).join("\\n");',
                      "    },",
                      "  },",
                      "];",
                    ].join("\n"),
                    diff: false,
                  },
                  tool: "load_extension",
                  offerAlways: false,
                },
              }),
            ],
          ]
        : []),
      ...(waiting.includes(38)
        ? [
            [
              "38",
              task(38, "pi.tool", 1, {
                background: false,
                owner: 36,
                state: GATE,
                approval: {
                  kind: "extension",
                  action: "load_extension",
                  target: "extensions/triage.js",
                  title: "Load the changed extension triage",
                  inputs: [{ label: "Tools", value: "triage_label: Label an issue by its area" }],
                  code: {
                    text: [
                      "⋯",
                      "    async execute({ issue }, { tools }) {",
                      "      const area = await guess(issue, tools);",
                      "-     await tools.bash({ command: `gh issue edit ${issue} --add-label ${area}` });",
                      '+     if (area === undefined) return "No area fits.";',
                      "+     await tools.bash({ command: `gh issue edit ${issue} --add-label area:${area}` });",
                      "      return `Labelled ${area}`;",
                      "    },",
                      "⋯",
                    ].join("\n"),
                    diff: true,
                  },
                  tool: "load_extension",
                  offerAlways: false,
                },
              }),
            ],
          ]
        : []),
    ]),
  };
};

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

/** The Library of s-library, as the Worker lists it; library.manage changes it for the rest of the test. */
type FixtureLibraryItem = {
  id: string;
  kind: "page" | "file";
  title: string;
  conversationId: number;
  bot: string;
  at: number;
  updatedAt: number;
  open: string;
  shared?: string;
  embed?: true;
  /** The snapshot it serves, as the Worker numbers a publish: a republish has a larger one. */
  version?: number;
};
/** s-embed's page, which Main shows inside its message. */
const EMBEDDED_PAGE: FixtureLibraryItem = {
  id: "p50",
  kind: "page",
  title: "Launch checklist",
  conversationId: 1,
  bot: "Main",
  at: 1_700_050_000_000,
  updatedAt: 1_700_050_000_000,
  open: "/api/pages/p50",
  embed: true,
  version: 1,
};
/** s-embed's second page, which Main's later turn shows once POST /test/publish {"id": "p51"} publishes it. */
const RELEASE_NOTES_PAGE: FixtureLibraryItem = {
  id: "p51",
  kind: "page",
  title: "Release notes",
  conversationId: 1,
  bot: "Main",
  at: 1_700_060_000_000,
  updatedAt: 1_700_060_000_000,
  open: "/api/pages/p51",
  embed: true,
  version: 1,
};
/** What each embedded page's current snapshot posts to its parent; /test/publish changes it with a new snapshot. */
const embeddedPosts = new Map<string, string>();
const firstPosts = (): void => {
  embeddedPosts.clear();
  embeddedPosts.set(EMBEDDED_PAGE.id, "Mark step 2 done");
  embeddedPosts.set(RELEASE_NOTES_PAGE.id, "Approve the notes");
};
firstPosts();
/**
 * The grant the app frames an embedded page's snapshot from, as the Worker's library.grant answers it: each answer is a
 * new one, good for twelve hours (GRANT_TTL_MS in src/protocol.ts) on the session's clock, which POST /test/grant-clock
 * moves on.
 */
const GRANT_TTL = 12 * 60 * 60 * 1000;
let grantClock = 4_102_444_800_000 - GRANT_TTL;
let grantsIssued = 0;
const embeddedGrant = (item: FixtureLibraryItem): string => {
  grantsIssued += 1;
  return `/api/p/repo/${item.id}.${grantClock + GRANT_TTL + grantsIssued}.v${item.version ?? 0}/`;
};
/** A page itself: one button, and a script that posts its message twice as it loads and on each press. */
const embeddedHtml = (title: string, post: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  "<style>html,body{margin:0;height:100%}button{width:100%;height:100%;font:600 18px system-ui}</style>" +
  `<button id="done">${title}</button><script>const text=${JSON.stringify(post)};` +
  'const post=()=>{parent.postMessage(text,"*");parent.postMessage(text,"*")};post();' +
  'document.getElementById("done").addEventListener("click",post)</script>';
const libraryThree = (): FixtureLibraryItem[] => [
  {
    id: "p31",
    kind: "page",
    title: "Signups, last 30 days",
    conversationId: 1,
    bot: "Main",
    at: 1_700_000_000_000,
    updatedAt: 1_700_040_000_000,
    open: "/api/pages/p31",
    shared: "/api/p/repo/sharedtoken31/",
  },
  {
    id: "p24",
    kind: "page",
    title: "Vendor quotes compared",
    conversationId: 40,
    bot: "Research",
    at: 1_699_900_000_000,
    updatedAt: 1_699_950_000_000,
    open: "/api/pages/p24",
  },
  {
    id: "p12",
    kind: "file",
    title: "Reconciled transactions",
    conversationId: 1,
    bot: "Main",
    at: 1_699_800_000_000,
    updatedAt: 1_699_800_000_000,
    open: "/api/pages/p12",
  },
];
/** A scenario's Library: s-embed's holds its first embedded page before the others. */
const libraryFor = (scenario: string): FixtureLibraryItem[] =>
  scenario === "s-embed" ? [{ ...EMBEDDED_PAGE }, ...libraryThree()] : libraryThree();
// `pnpm app:shot` picks the scenario by SUPERAGENT_FIXTURE_SCENARIO, as selectScenario does above.
let library = libraryFor(process.env.SUPERAGENT_FIXTURE_SCENARIO ?? mode.scenario);
let lastLibrary = "";
let libraryShares = 0;

const task = (id: number, kind: string, conversationId: number, fields: object): unknown => ({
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

/** Appends one entry to the view the socket holds of a conversation, as the server's operations do. */
const append = (socket: Socket, conversationId: number, entry: unknown): void => {
  const at = socket.data.entries.get(conversationId) ?? 0;
  socket.data.entries.set(conversationId, at + 1);
  send(socket, {
    type: "conversation.ops",
    conversationId,
    ops: [["p", ["entries"], at, 0, [entry]]],
  });
};

/** One line of the last thing each bot said, as plain text, as the Worker lists it with the bot's row. */
const SAID: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  "s-said": {
    1: "Deployed to staging, see the notes.",
    2: "Release notes v2 is ready: fixes and features.",
  },
};

const sessionOf = (socket: Socket): unknown => ({
  ...(workspacePrimaryBots.has(socket.data.workspace)
    ? { primaryBot: workspacePrimaryBots.get(socket.data.workspace) }
    : {}),
  ...(mode.resetId === "" ? {} : { resetId: mode.resetId }),
  conversations: [
    ...conversationsOf(socket.data.id).map((row) => {
      const said = SAID[socket.data.id]?.[row.id];
      return said === undefined ? row : { ...row, said };
    }),
    // A chat the person removed for good is gone; the rest carry the name they show and the attributes of their row.
    ...personChats
      .filter(({ id }) => !deletedChats.has(id))
      .map((chat) => {
        // The person's own name wins while it is set; an unnamed chat carries no title at all.
        const name = chat.rename ?? chat.title;
        return {
          id: chat.id,
          ...(name === "" ? {} : { title: name }),
          ...(chat.archived === true ? { archived: true } : {}),
          ...(chat.pinnedAt === undefined ? {} : { pinnedAt: chat.pinnedAt }),
          ...(chat.label === undefined ? {} : { label: chat.label }),
          // Every bot wears a picture: the one the person picked, or its own, as the Worker gives it. A group wears
          // its members instead.
          ...(chat.members === undefined
            ? { picture: chat.picture ?? defaultBotPicture(chat.id) }
            : { members: chat.members }),
        };
      }),
  ],
  ...(socket.data.id === "s-shot" ? { activity: activityGraph(), scheduled: scheduledLeft() } : {}),
  ...(apps.forms.length === 0 ? {} : { forms: apps.forms }),
  // The repair in force, as the Worker's snapshot carries it: one line wherever a person looks.
  ...(configOverride === null
    ? {}
    : {
        config: {
          keys: overrideKeys(configOverride.text),
          by: configOverride.by,
          at: configOverride.at,
        },
      }),
  ...(socket.data.id === "s-activity"
    ? { activity: activityGraph(), scheduled: scheduledLeft() }
    : {}),
  ...(socket.data.id === "s-busy" ? { activity: busyGraph(1), scheduled: scheduledTwo() } : {}),
  ...(socket.data.id === "s-approvals" ? { activity: approvalGraph() } : {}),
  ...(socket.data.id === "s-question" ? { activity: questionGraph() } : {}),
  ...(socket.data.id === "s-extension" ? { activity: extensionGraph() } : {}),
  ...(socket.data.id === "s-chats" || socket.data.id === "s-long-repo"
    ? { activity: approvalGraph([31]) }
    : {}),
  // The week's model spend against the workspace's pool, while it has one.
  ...(spendPool === null ? {} : { spend: spendUsage() }),
  ...((socket.data.id === "s-library" ||
    socket.data.id === "s-details" ||
    socket.data.id === "s-embed") &&
  library.length > 0
    ? { library }
    : {}),
  ...(socket.data.id === "s-details" ? { scheduled: scheduledLeft() } : {}),
  // The person's own draft: what they were writing, and no one else's.
  ...(drafts.has(socket.data.username) ? { draft: drafts.get(socket.data.username) } : {}),
});

/** A bot said something: every socket of the scenario is sent the bot's row with the line, as the Worker sends it. */
const sayInRow = (socket: Socket, conversationId: number, said: string): void => {
  for (const each of sockets) {
    if (each.data.id !== socket.data.id) continue;
    const { conversations } = sessionOf(each) as { conversations: { id: number }[] };
    const row = conversations.find(({ id }) => id === conversationId);
    if (row !== undefined)
      send(each, { type: "conversation.created", conversation: { ...row, said } });
  }
};

let lostPage: { type: string; command: string; requestId: string } | undefined;
const connect = (socket: Socket): void => {
  // The session `s-draft` holds this person's unsent message, as a session that outlived a reload does: words, the
  // quote they were answering, and an image whose file the store no longer holds, so the restore must keep the words.
  if (socket.data.id === "s-draft") {
    drafts.set(socket.data.username, {
      text: "Half a thought about the deploy",
      quoteAuthor: "kim",
      quoteText: "The deploy needs a second look",
      conversationId: 1,
      images: [{ path: "/tmp/gone.png", type: "image/png", name: "gone.png", bytes: 12 }],
    });
  }
  send(socket, { type: "session.snapshot", session: sessionOf(socket) });
  send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
  if (socket.data.id === "s-page-lost" && socket.data.connection > 1 && lostPage !== undefined) {
    send(socket, { ...lostPage, ok: true, page: { items: [user(2, 1, "Stale reply")] } });
    lostPage = undefined;
  }
  // Session s-alpha streams one more answer once connected.
  if (socket.data.id === "s-alpha") append(socket, 1, assistant(4, 1, "Streamed reply."));
  // The session `s-closing` loses its connection once it has said its piece.
  if (socket.data.id === "s-closing") setTimeout(() => socket.close(1001, "going away"), 200);
};

const handle = (socket: Socket, raw: string): void => {
  const command = JSON.parse(raw);
  if (command.type === "presence.typing") {
    lastTyping = command.typing === true;
    return;
  }
  if (mode.deaf) return;
  received.set(command.type, (received.get(command.type) ?? 0) + 1);
  const result = { type: "command.result", command: command.type, requestId: command.requestId };
  if (command.type === "session.search") {
    // "disk" is found twice, "many" in more messages than are listed, "broken" fails, anything else is in no message.
    const term = String(command.term).toLowerCase();
    if (term === "broken") {
      send(socket, { ...result, ok: false, error: { code: "failed", message: "Search failed" } });
    } else {
      const matches =
        term === "disk" || term === "many"
          ? [
              {
                conversationId: 1,
                entryId: 2,
                role: "user",
                author: "kim",
                snippet: "Is the disk fix in?",
                at: 1_700_000_000_000,
              },
              {
                conversationId: 2,
                entryId: 4,
                role: "assistant",
                snippet: "…free the runner's disk before the export…",
                at: 1_699_900_000_000,
              },
            ]
          : term === "ancient"
            ? [
                {
                  conversationId: 1,
                  entryId: 10,
                  role: "user",
                  author: "kim",
                  snippet: "Question 10 (ancient)",
                  at: stamp(10),
                },
              ]
            : term === "ghost"
              ? [
                  {
                    conversationId: 1,
                    entryId: 1,
                    role: "user",
                    author: "kim",
                    snippet: "Vanished ghost entry",
                    at: stamp(1),
                  },
                ]
              : term === "needle"
                ? [
                    {
                      conversationId: 1,
                      entryId: 23,
                      role: "assistant",
                      snippet: "Found the needle.",
                      at: stamp(23),
                    },
                  ]
                : [];
      send(socket, {
        ...result,
        ok: true,
        matches,
        ...(term === "many" ? { truncated: true } : {}),
      });
    }
    return;
  }
  if (command.type === "conversation.entries") {
    if (socket.data.id === "s-page-lost" && socket.data.connection === 1 && command.limit !== 1) {
      lostPage = result;
      return;
    }
    // A page of the stored entries in the range asked for, as many as the limit allows.
    const maxStored = socket.data.id === "s-deep-history" ? 125 : 21;
    const from = Math.max(2, command.minEntryId ?? 2);
    const to = Math.min(maxStored, command.maxEntryId ?? maxStored);
    const all = from > to ? [] : range(from, to);
    const ordered = command.order === "ascending" ? all : all.reverse();
    const items = ordered.slice(0, command.limit);
    send(socket, {
      ...result,
      ok: true,
      page: { items, ...(ordered.length > items.length ? { next: { more: true } } : {}) },
    });
  } else if (command.type === "approval.decide") {
    // As the Worker does: the answer is the parked call's signal, and the call leaves the graph as it runs or ends.
    lastDecided = {
      taskId: command.taskId,
      decision: command.decision,
      ...(command.body === undefined ? {} : { body: command.body }),
    };
    decidedTasks.add(command.taskId);
    send(socket, { ...result, ok: true });
    for (const each of sockets)
      if (each.data.id === "s-approvals")
        send(each, { type: "session.activity", activity: approvalGraph() });
      else if (each.data.id === "s-question")
        send(each, { type: "session.activity", activity: questionGraph() });
      else if (each.data.id === "s-extension")
        send(each, { type: "session.activity", activity: extensionGraph() });
  } else if (command.type === "approval.rules") {
    // As the Worker does: a change that lets more run without asking (an Allow rule, a removal, Auto Review off) is
    // held until the person confirms it, and every answer carries the rules after it.
    const change = command.change as
      | { action: "add"; effect: "ask" | "allow"; when: string; tool: string; operation?: string }
      | { action: "remove"; id: string }
      | { action: "auto_review"; on: boolean }
      | undefined;
    const loosens =
      change !== undefined &&
      ((change.action === "add" && change.effect === "allow") ||
        change.action === "remove" ||
        (change.action === "auto_review" && !change.on));
    if (loosens && command.confirmed !== true) {
      send(socket, {
        ...result,
        ok: false,
        error: { code: "confirm", message: "This lets more run without asking: confirm it first." },
      });
      return;
    }
    if (change?.action === "add") {
      approvalRules.next += 1;
      approvalRules.rules.push({
        id: String(approvalRules.next),
        effect: change.effect,
        when: change.when,
        tool: change.tool,
        ...(change.operation === undefined ? {} : { operation: change.operation }),
      });
    } else if (change?.action === "remove") {
      approvalRules.rules = approvalRules.rules.filter(({ id }) => id !== change.id);
    } else if (change?.action === "auto_review") {
      approvalRules.autoReview = change.on;
    }
    send(socket, {
      ...result,
      ok: true,
      rules: { autoReview: approvalRules.autoReview, rules: approvalRules.rules },
    });
  } else if (command.type === "schedule.test") {
    testedRoutines.add(String(command.scheduleId));
    send(socket, { ...result, ok: true });
    for (const each of sockets)
      send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
  } else if (command.type === "schedule.cancel") {
    // As the Worker does: the instruction's delivery ends, and the session sends its list without it.
    lastCancelled = String(command.scheduleId);
    scheduledCancelled.add(lastCancelled);
    send(socket, { ...result, ok: true });
    for (const each of sockets)
      send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
  } else if (command.type === "schedule.pause" || command.type === "schedule.resume") {
    // As the Worker does: the paused document changes, and the session sends its list with the row marked or not.
    const id = String(command.scheduleId);
    if (command.type === "schedule.pause") scheduledPaused.add(id);
    else scheduledPaused.delete(id);
    send(socket, { ...result, ok: true });
    for (const each of sockets)
      send(each, { type: "session.scheduled", scheduled: scheduledLeft() });
  } else if (command.type === "library.grant") {
    // As the Worker does over the signed-in socket: the grant that frames the page's current snapshot.
    const item = library.find((each) => each.id === String(command.itemId));
    send(
      socket,
      item === undefined
        ? {
            ...result,
            ok: false,
            error: { code: "not_found", message: `The Library has no item ${command.itemId}` },
          }
        : { ...result, ok: true, grant: embeddedGrant(item) },
    );
  } else if (command.type === "library.manage") {
    // As the Worker does: sharing makes a new link, stopping ends it, removing takes the row away.
    const id = String(command.itemId);
    const action = String(command.action);
    lastLibrary = `${id}/${action}`;
    const item = library.find((each) => each.id === id);
    if (item === undefined) {
      send(socket, {
        ...result,
        ok: false,
        error: { code: "invalid_command", message: `The Library has no item ${id}` },
      });
      return;
    }
    if (action === "share" && item.shared === undefined)
      item.shared = `/api/p/repo/newtoken${++libraryShares}/`;
    if (action === "unshare") delete item.shared;
    if (action === "remove") library = library.filter((each) => each.id !== id);
    send(socket, { ...result, ok: true });
    for (const each of sockets) send(each, { type: "session.library", library });
  } else if (command.type === "conversation.create") {
    // The Worker makes an ownerless conversation in the active workspace.
    if (!["s-chats", "s-long-repo", "s-new"].includes(socket.data.id)) {
      send(socket, {
        ...result,
        ok: false,
        error: { code: "refused", message: "This scenario holds no chat to start" },
      });
      return;
    }
    // A bot made with a name keeps it, as the person's own; one made without is named by its first message.
    const id = 40 + personChats.length;
    const name = typeof command.name === "string" ? command.name.trim().slice(0, 80) : "";
    // A group chat names its bots, as the Worker's document does.
    const members = Array.isArray(command.members) ? command.members.map(Number) : undefined;
    personChats.push({
      id,
      title: "",
      ...(name === "" ? {} : { rename: name }),
      ...(members === undefined ? {} : { members }),
    });
    for (const each of sockets)
      if (each.data.id === socket.data.id)
        send(each, { type: "session.snapshot", session: sessionOf(each) });
    send(socket, { ...result, ok: true, conversationId: id });
  } else if (command.type === "draft.save") {
    // What the person is writing, under their own name: their snapshot carries it back, and nobody else's does.
    lastDraft = command.draft;
    lastDraftOf = socket.data.username;
    drafts.set(socket.data.username, command.draft);
    send(socket, { ...result, ok: true });
  } else if (command.type === "draft.clear") {
    const owner = socket.data.username;
    if (
      command.conversationId === undefined ||
      drafts.get(owner)?.conversationId === command.conversationId
    ) {
      drafts.delete(owner);
      lastDraft = null;
      lastDraftOf = owner;
    }
    send(socket, { ...result, ok: true });
  } else if (command.type === "conversation.manage") {
    // The four things a person may do to a chat of their own, as the Worker does them: the name the person's wins,
    // archive and pin are attributes of the row, and a delete is refused for a chat a fork still reads and removes the
    // chat otherwise. The Worker answers in words of its own when it refuses.
    const chat = personChats.find(({ id }) => id === command.conversationId);
    const refused = (message: string): void =>
      send(socket, { ...result, ok: false, error: { code: "refused", message } });
    if (chat === undefined || deletedChats.has(chat.id)) {
      refused("Only a chat you started in this session can be managed.");
      return;
    }
    const action = command.action as {
      kind: string;
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      picture?: string;
      label?: string;
    };
    if (action.kind === "picture" && isBotPicture(action.picture)) {
      chat.picture = action.picture;
    } else if (action.kind === "label") {
      const label = String(action.label ?? "")
        .trim()
        .slice(0, 40);
      if (label === "") delete chat.label;
      else chat.label = label;
    } else if (action.kind === "rename") {
      const name = String(action.title ?? "")
        .trim()
        .slice(0, 80);
      if (name === "") {
        // Clearing the person's name hands the chat back to the agent, which names it again from the next message.
        delete chat.rename;
        chat.title = "";
      } else chat.rename = name;
    } else if (action.kind === "archive") {
      if (action.archived === true) chat.archived = true;
      else delete chat.archived;
    } else if (action.kind === "pin") {
      if (action.pinned === true) chat.pinnedAt = Date.now();
      else delete chat.pinnedAt;
    } else if (action.kind === "delete") {
      const fork = [...forkedConversations].find(([, each]) => each.parent === chat.id);
      if (fork !== undefined) {
        refused(
          `A conversation forked from this chat (chat ${fork[0]}) keeps reading its history, so this chat cannot be removed.`,
        );
        return;
      }
      deletedChats.add(chat.id);
    } else {
      refused("Only a chat you started in this session can be managed.");
      return;
    }
    for (const each of sockets) send(each, { type: "session.snapshot", session: sessionOf(each) });
    send(socket, { ...result, ok: true });
  } else if (command.type === "conversation.open") {
    if (deletedChats.has(command.conversationId)) {
      // A chat a person removed is gone: its transcript is unreachable, as the Worker's own removal leaves it.
      send(socket, {
        ...result,
        ok: false,
        error: {
          code: "command_failed",
          message: `Conversation ${command.conversationId} does not exist`,
        },
      });
      return;
    }
    lastOpened = command.conversationId;
    send(socket, {
      type: "conversation.view",
      conversationId: command.conversationId,
      view: view(socket, command.conversationId),
    });
    send(socket, { ...result, ok: true });
  } else if (command.type === "prompt.submit") {
    if (command.content === "fail") {
      send(socket, {
        ...result,
        ok: false,
        error: { code: "busy", message: "The agent is busy." },
      });
      return;
    }
    if (deletedChats.has(command.conversationId)) {
      // A chat a person removed takes no message: the session no longer holds it.
      send(socket, {
        ...result,
        ok: false,
        error: {
          code: "command_failed",
          message: `Conversation ${command.conversationId} does not exist`,
        },
      });
      return;
    }
    if (typeof command.page === "string") {
      // As the Worker's admitPageMessage: the page's bot gets it, marked as from the page, whatever chat is open.
      const page =
        socket.data.id === "s-embed"
          ? library.find((each) => each.id === command.page && each.embed === true)
          : undefined;
      if (page === undefined) {
        send(socket, {
          ...result,
          ok: false,
          error: { code: "refused", message: "This page can no longer send its bot a message." },
        });
        return;
      }
      lastPrompt = `${page.conversationId}/page ${page.id}/${command.content}`;
      socket.data.next += 1;
      const at = Date.now();
      const author = socket.data.username;
      append(socket, page.conversationId, {
        id: 100 + socket.data.next,
        conversationId: page.conversationId,
        kind: "app.person-input",
        data: {
          author,
          text: command.content,
          images: [],
          at,
          page: { id: page.id, title: page.title },
        },
        model: [
          {
            role: "user",
            content: `[From the page ${page.id} "${page.title}", sent by ${author}]\n${command.content}`,
            timestamp: at,
          },
        ],
      });
      send(socket, { ...result, ok: true, conversationId: page.conversationId, submissionId: 1 });
      return;
    }
    lastPrompt = `${command.conversationId}/${command.content}`;
    lastPromptImages = Array.isArray(command.images) ? command.images.length : 0;
    if (socket.data.id === "s-send") {
      sendStage = 1;
      send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
      send(socket, { ...result, ok: true, submissionId: 1 });
      return;
    }
    socket.data.next += 1;
    const photos = Array.isArray(command.images) ? command.images : [];
    // An entry carries an image the way the Worker stores one: the person's words, then the image parts.
    const content =
      photos.length === 0
        ? command.content
        : [
            ...(command.content === "" ? [] : [{ type: "text", text: command.content }]),
            ...photos.map((each: { type: string; data: string }) => image(each.data, each.type)),
          ];
    append(
      socket,
      command.conversationId,
      user(100 + socket.data.next, command.conversationId, content),
    );
    // s-said's Main answers in Markdown, and every client's row of it reads the answer's line, as plain text.
    if (socket.data.id === "s-said" && command.conversationId === 1) {
      append(
        socket,
        1,
        assistant(
          200 + socket.data.next,
          1,
          "**Shipped** the _fix_, see [the PR](https://x.example/9).",
        ),
      );
      sayInRow(socket, 1, "Shipped the fix, see the PR.");
      send(socket, { ...result, ok: true, submissionId: 1 });
      return;
    }
    // A group chat runs no agent: its first bot answers in the group in its own name and picture, as post_to_group
    // writes it.
    const grouped = personChats.find(({ id }) => id === command.conversationId)?.members;
    if (grouped !== undefined) {
      const first = grouped[0] ?? 1;
      const own = personChats.find(({ id }) => id === first);
      append(socket, command.conversationId, {
        id: 300 + socket.data.next,
        conversationId: command.conversationId,
        kind: "app.bot-post",
        data: {
          from: first,
          name: first === 1 ? "Main" : (own?.rename ?? own?.title ?? `Bot ${first}`),
          picture: first === 1 ? "🤖" : (own?.picture ?? defaultBotPicture(first)),
          text: "I can take this one.",
          at: stamp(300),
        },
      });
      sayInRow(socket, command.conversationId, "I can take this one.");
      send(socket, { ...result, ok: true, conversationId: command.conversationId });
      return;
    }
    // A chat a person started is named after its first message, as the Worker's naming task titles it; a chat the
    // person named with words of their own keeps that name.
    const chat = personChats.find(({ id }) => id === command.conversationId);
    if (chat !== undefined && chat.title === "" && chat.rename === undefined) {
      // The first words of the message, as the Worker's naming task answers with a handful of them.
      chat.title = command.content.trim().split(/\s+/).slice(0, 3).join(" ");
      for (const each of sockets)
        if (each.data.id === socket.data.id)
          send(each, { type: "session.snapshot", session: sessionOf(each) });
      append(socket, command.conversationId, assistant(200, command.conversationId, "On it."));
      sayInRow(socket, command.conversationId, "On it.");
    }
    send(socket, { ...result, ok: true, submissionId: 1 });
  } else if (command.type === "fork.submit") {
    if (command.direction === "fail") {
      // What the server refuses: a fork it cannot make says why, in the app's own error line.
      send(socket, {
        ...result,
        ok: false,
        error: { code: "not_forkable", message: "That message cannot be forked." },
      });
      return;
    }
    lastFork = {
      conversationId: command.conversationId,
      entryId: command.entryId,
      kind: command.kind,
      direction: command.direction,
    };
    forkSeq += 1;
    const forkedId = 900 + forkSeq;
    const parent = view(socket, command.conversationId) as { entries?: { id: number }[] };
    const history = (parent.entries ?? []).filter((entry) => entry.id <= command.entryId);
    const nextEntry = Math.max(command.entryId, ...history.map((entry) => entry.id)) + 1;
    // The fork carries the history up to the message, then the person's direction as their message there.
    forkedViews.set(forkedId, [
      ...history,
      user(nextEntry, forkedId, `[kim]\n${command.direction}`),
    ]);
    // A message forks into a conversation of its own, named by the direction that opened it. The chat it was forked from keeps it: the fork reads that chat's history, so the chat cannot go.
    const title = command.direction.split("\n")[0]!.trim() || "Forked conversation";
    forkedConversations.set(forkedId, { title, parent: command.conversationId });
    send(socket, {
      type: "conversation.created",
      conversation: { id: forkedId, owner: { conversationId: 1 }, title },
    });
    send(socket, { ...result, ok: true, conversationId: forkedId });
  }
};

/** A still of a bot's screen: the chart s-images attaches, as a page the bot has open. */
const STILL = Uint8Array.from(atob(CHART), (character) => character.charCodeAt(0));

/** The workspace's browser as src/browser.ts answers it: a bot's still, the live screen and Teach a task. */
async function computerAnswer(request: Request, path: string): Promise<Response> {
  const rest = path.slice("/api/computer/".length);
  const body = async (): Promise<Record<string, unknown>> =>
    ((await request.json().catch(() => ({}))) as Record<string, unknown>) ?? {};
  if (rest === "still" && request.method === "GET")
    return mode.computer === "asleep"
      ? new Response(null, { status: 204, headers: cors })
      : new Response(STILL, { headers: { ...cors, "Content-Type": "image/png" } });
  if (rest.startsWith("screen/"))
    return new Response("<!doctype html><title>Screen</title><p>The bot's screen</p>", {
      headers: { ...cors, "Content-Type": "text/html; charset=utf-8" },
    });
  if (rest === "status" && request.method === "GET")
    return json({
      running: mode.computer !== "asleep",
      ...(recordingAt === 0
        ? {}
        : { recording: { startedAt: recordingAt, steps: 0, bot: recordingBot } }),
    });
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const sent = await body();
  const chat = typeof sent.chat === "number" ? sent.chat : 1;
  if (rest === "show") {
    lastComputer = `show-${chat}`;
    return json({ ok: true });
  }
  if (rest === "record") {
    lastComputer = `record-${chat}`;
    recordingAt = Date.now();
    recordingBot = chat;
    return json({ startedAt: recordingAt });
  }
  if (rest === "record/stop") {
    if (recordingAt === 0 || sent.startedAt !== recordingAt)
      return json({ ok: false, error: "That recording is no longer there to save" }, 404);
    lastComputer = `record-stop-${chat}`;
    lastTaught = typeof sent.description === "string" ? sent.description : "";
    recordingAt = 0;
    return json({ ok: true, conversationId: chat, steps: 4 });
  }
  if (rest === "record/cancel") {
    if (sent.startedAt !== recordingAt) return json({ ok: true });
    lastComputer = `record-cancel-${chat}`;
    recordingAt = 0;
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

const server = Bun.serve<Data>({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(request, srv) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const media = {
      "/qa/chart.png": "photo.png",
      "/qa/demo.mp4": "reply-demo.mp4",
      "/qa/notes.mp3": "reply-notes.mp3",
      "/qa/report.pdf": "reply-report.pdf",
    }[url.pathname];
    if (request.method === "GET" && media !== undefined) {
      return new Response(Bun.file(new URL(`../fixtures/${media}`, import.meta.url)), {
        headers: cors,
      });
    }
    if (url.pathname === "/test/mode" && request.method === "POST") {
      return request
        .json()
        .then(
          (body: {
            auth?: boolean;
            cookie?: boolean;
            sessions?: string;
            socket?: string;
            identity?: string;
            offline?: boolean;
            deaf?: boolean;
            tokens?: string;
            scenario?: string;
            resetId?: string;
            served?: boolean;
            voice?: string;
            machine?: string;
            signIn?: string;
            workspaceDelete?: string;
            devices?: string;
            frameAncestors?: string;
            primary?: string;
          }) => {
            if (body.primary !== undefined) {
              mode.primary = body.primary;
              if (mode.primary === "ok") for (const release of primaryHeld.splice(0)) release();
            }
            if (body.devices !== undefined) mode.devices = body.devices;
            if (body.voice !== undefined) mode.voice = body.voice;
            if (body.workspaceDelete !== undefined) mode.workspaceDelete = body.workspaceDelete;
            if (body.cookie !== undefined) mode.cookie = body.cookie;
            if (body.sessions !== undefined) mode.sessions = body.sessions;
            if (body.socket !== undefined) mode.socket = body.socket;
            if (body.deaf !== undefined) mode.deaf = body.deaf;
            if (body.tokens !== undefined) mode.tokens = body.tokens;
            if (body.scenario !== undefined) {
              scheduledCancelled.clear();
              scheduledPaused.clear();
              testedRoutines.clear();
              lastCancelled = "";
              decidedTasks.clear();
              lastDecided = undefined;
              approvalRules.autoReview = true;
              approvalRules.next = 0;
              approvalRules.rules = [];
              library = libraryFor(body.scenario);
              firstPosts();
              lastLibrary = "";
              libraryShares = 0;
              selectScenario(body.scenario);
            }
            if (body.computer === "ok" || body.computer === "asleep") mode.computer = body.computer;
            // The computer's action under way ends, or starts, as another person's would.
            if (body.machine === "" || body.machine === "recover" || body.machine === "reset")
              machine.running = body.machine;
            if (body.resetId !== undefined) {
              mode.resetId = body.resetId;
              drafts.clear();
            }
            // The provider's page answers the sign-in it holds.
            if (body.signIn === "finish" || body.signIn === "refuse") endSignIn(body.signIn);
            if (body.served !== undefined) mode.served = body.served;
            if (body.frameAncestors !== undefined) mode.frameAncestors = body.frameAncestors;
            if (body.auth !== undefined) mode.auth = body.auth;
            if (body.identity !== undefined) mode.identity = body.identity;
            if (body.offline !== undefined) mode.offline = body.offline;
            if (mode.offline) for (const socket of sockets) socket.close(1001, "going away");
            if (body.socket === "terminal")
              for (const socket of sockets) socket.close(1002, "fixture terminal close");
            return json({ ok: true });
          },
        );
    }
    // The iPhone revoked from another device: its token is refused and its sockets close, as the Worker does.
    if (url.pathname === "/test/revoke-phone" && request.method === "POST") {
      revokePhone();
      return json({ ok: true });
    }
    const computerCall = /^\/test\/computer\/(.+)$/u.exec(url.pathname);
    if (computerCall !== null) {
      const description = url.searchParams.get("description");
      return computerCall[1] === lastComputer &&
        (description === null || description === lastTaught)
        ? json({ ok: true })
        : json({ last: lastComputer, description: lastTaught }, 409);
    }
    if (url.pathname === "/test/typing" && request.method === "POST") {
      return request.json().then((body: { usernames: string[] }) => {
        for (const socket of sockets)
          send(socket, { type: "presence.typing", conversationId: 1, usernames: body.usernames });
        return json({ ok: true });
      });
    }
    if (url.pathname === "/test/stage" && request.method === "POST") {
      return request.json().then((body: { n: number }) => {
        sendStage = body.n;
        for (const socket of sockets)
          send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
        return json({ ok: true });
      });
    }
    if (url.pathname === "/test/finish" && request.method === "POST") {
      for (const socket of sockets) {
        append(socket, 1, assistant(4, 1, "Work finished."));
        send(socket, {
          type: "conversation.ops",
          conversationId: 1,
          ops: [
            ["d", ["docs", "pi.live", "generation"]],
            ["d", ["docs", "pi.live", "run"]],
          ],
        });
      }
      return json({ ok: true });
    }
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
    if (url.pathname === "/test/scheduled" && request.method === "POST") {
      return request.json().then((body: { scheduled: "none" | "two" }) => {
        const scheduled = body.scheduled === "none" ? [] : scheduledLeft();
        for (const socket of sockets) send(socket, { type: "session.scheduled", scheduled });
        return json({ ok: true });
      });
    }
    const prompted = /^\/test\/prompt\/(.+)$/.exec(url.pathname);
    if (prompted !== null && request.method === "GET") {
      const holds = lastPrompt === decodeURIComponent(prompted[1]!);
      return json({ holds }, holds ? 200 : 409);
    }
    // The last fork the app asked for, as conversation/entry/kind/direction.
    const forked = /^\/test\/forked\/(.+)$/.exec(url.pathname);
    if (forked !== null && request.method === "GET") {
      const asked = decodeURIComponent(forked[1]!);
      const holds =
        lastFork !== undefined &&
        asked === `${lastFork.conversationId}/${lastFork.entryId}/${lastFork.direction}`;
      return json({ holds }, holds ? 200 : 409);
    }
    const counted = /^\/test\/prompt-images\/(\d+)$/.exec(url.pathname);
    if (counted !== null && request.method === "GET") {
      const holds = lastPromptImages === Number(counted[1]);
      return json({ holds }, holds ? 200 : 409);
    }
    const voiced = /^\/test\/voice\/(.+)$/.exec(url.pathname);
    if (voiced !== null && request.method === "GET") {
      const holds =
        lastVoice.type === decodeURIComponent(voiced[1]!) &&
        lastVoice.bytes > 0 &&
        lastVoice.requestId !== "";
      return json({ holds, lastVoice }, holds ? 200 : 409);
    }
    if (url.pathname === "/test/draft") {
      if (request.method === "POST") {
        drafts.clear();
        lastDraft = null;
        lastDraftOf = "";
        return json({ ok: true });
      }
      return json({ of: lastDraftOf, draft: lastDraft }, 200);
    }
    const decided = /^\/test\/decided\/(\d+)\/(\w+)$/.exec(url.pathname);
    if (decided !== null && request.method === "GET") {
      const body = url.searchParams.get("body");
      const holds =
        lastDecided?.taskId === Number(decided[1]) &&
        lastDecided.decision === decided[2] &&
        (body === null || lastDecided.body === body);
      return json({ holds, last: lastDecided ?? null }, holds ? 200 : 409);
    }
    const cancelledId = /^\/test\/cancelled\/([^/]+)$/.exec(url.pathname);
    if (cancelledId !== null && request.method === "GET") {
      const holds = lastCancelled === decodeURIComponent(cancelledId[1]!);
      return json({ holds }, holds ? 200 : 409);
    }
    const managed = /^\/test\/library\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (managed !== null && request.method === "GET") {
      const holds = lastLibrary === `${managed[1]}/${managed[2]}`;
      return json({ holds }, holds ? 200 : 409);
    }
    const opened = /^\/test\/opened\/(\d+)$/.exec(url.pathname);
    if (opened !== null && request.method === "GET") {
      const holds = lastOpened === Number(opened[1]);
      return json({ holds }, holds ? 200 : 409);
    }
    const count = /^\/test\/received\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (count !== null && request.method === "GET") {
      const holds = (received.get(count[1]!) ?? 0) === Number(count[2]);
      return json({ holds }, holds ? 200 : 409);
    }
    const credentialed = /^\/test\/credentials\/(\d+)$/.exec(url.pathname);
    if (credentialed !== null && request.method === "GET") {
      const holds = credentials === Number(credentialed[1]);
      return json({ holds }, holds ? 200 : 409);
    }
    const check = /^\/test\/(sockets|typing|username)\/(.+)$/.exec(url.pathname);
    if (check !== null && request.method === "GET") {
      const [, what, value] = check;
      const holds =
        what === "sockets"
          ? sockets.size === Number(value)
          : what === "typing"
            ? String(lastTyping) === value
            : usernames.has(decodeURIComponent(value!));
      return json({ holds }, holds ? 200 : 409);
    }
    // A bot publishes an embedded page, or publishes it again: a new snapshot, whose page posts `post` (`repeat` times
    // over), and the Library sent to every socket after it, as the Worker's publish_page does.
    if (url.pathname === "/test/publish" && request.method === "POST") {
      return request.json().then((body: { id?: string; post?: string; repeat?: number }) => {
        const id = body.id ?? EMBEDDED_PAGE.id;
        const held = library.find((each) => each.id === id);
        if (held !== undefined) {
          held.version = (held.version ?? 0) + 1;
          held.updatedAt += 1000;
        } else
          library.unshift({
            ...(id === RELEASE_NOTES_PAGE.id ? RELEASE_NOTES_PAGE : EMBEDDED_PAGE),
          });
        if (body.post !== undefined) embeddedPosts.set(id, body.post.repeat(body.repeat ?? 1));
        for (const each of sockets) send(each, { type: "session.library", library });
        return json({ ok: true });
      });
    }
    // Hours pass on the session's clock: grants minted before run toward their expiry.
    if (url.pathname === "/test/grant-clock" && request.method === "POST") {
      return request.json().then((body: { advance?: number }) => {
        grantClock += body.advance ?? 0;
        return json({ ok: true });
      });
    }
    // A published page opens by its grant alone, before any sign-in, as the Worker's PAGE_ROUTE does, until the grant
    // expires; a grant opens the page's current snapshot. The fixture is not the web app's origin, so it leaves out the
    // Worker's `frame-ancestors` unless POST /test/mode {"frameAncestors"} names one.
    const granted = /^\/api\/p\/repo\/(p\d+)\.(\d+)\.v\d+\/$/.exec(url.pathname);
    if (granted !== null && request.method === "GET") {
      const item = library.find((each) => each.id === granted[1] && each.embed === true);
      if (item === undefined || Number(granted[2]) <= grantClock)
        return json({ error: "No such page" }, 404);
      // Counted as GET /test/received/page.<id>/<n> reads it: each load of a frame, so a reload shows.
      received.set(`page.${item.id}`, (received.get(`page.${item.id}`) ?? 0) + 1);
      return new Response(embeddedHtml(item.title, embeddedPosts.get(item.id) ?? ""), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" +
            (mode.frameAncestors === "" ? "" : `; frame-ancestors ${mode.frameAncestors}`),
          "Cache-Control": "private, no-store",
        },
      });
    }
    const presentedToken =
      request.headers.get("authorization") === `Bearer ${TOKEN}` ||
      url.searchParams.get("token") === TOKEN;
    const bearer = presentedToken && !phoneRevoked;
    const carried = request.headers.has("authorization") || url.searchParams.has("token");
    if (url.pathname.startsWith("/api/") && carried) credentials += 1;
    const signedIn = (request.headers.get("cookie") ?? "").includes("CF_Authorization=");
    if (url.pathname.startsWith("/api/") && mode.cookie && (!signedIn || carried))
      return json({ error: "unauthorized" }, 401);
    if (url.pathname.startsWith("/api/") && mode.auth && !bearer)
      return json({ error: "unauthorized" }, 401);
    if (url.pathname === "/api/tokens" && request.method === "POST") {
      if (mode.tokens === "disabled") return json({ error: "Device tokens are not enabled" }, 404);
      if (mode.tokens === "broken") return new Response("oops", { status: 500, headers: cors });
      if (mode.tokens === "forbidden")
        return json({ error: "Only a signed-in person can create a device token" }, 403);
      minted += 1;
      devices.unshift({
        id: `dev_minted_${minted}`,
        label: "",
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_900_000_000_000,
        older: false,
      });
      return json({
        token: `pst_minted_${minted}`,
        id: `dev_minted_${minted}`,
        expiresAt: 1_900_000_000,
      });
    }
    // The person's devices, as the Worker lists and revokes them (src/device-routes.ts).
    const deviceRoute = /^\/api\/devices(?:\/([^/]+))?\/?$/u.exec(url.pathname);
    if (deviceRoute !== null) {
      if (mode.devices === "broken")
        return json({ error: "The device directory did not answer" }, 500);
      const listed = () =>
        json({
          devices: devices.map((each) => ({
            ...each,
            current: bearer && each.id === PHONE_DEVICE,
          })),
        });
      const id = deviceRoute[1];
      if (id === undefined && request.method === "GET") return listed();
      if (id !== undefined && request.method === "DELETE") {
        // Counted as GET /test/received/devices.revoke/<n> reads it: a cancelled confirmation sends nothing.
        received.set("devices.revoke", (received.get("devices.revoke") ?? 0) + 1);
        if (!devices.some((each) => each.id === decodeURIComponent(id)))
          return json({ error: "No such device" }, 404);
        if (decodeURIComponent(id) === PHONE_DEVICE) revokePhone();
        devices = devices.filter((each) => each.id !== decodeURIComponent(id));
        return listed();
      }
      return json({ error: "Method not allowed" }, 405);
    }
    // The person's workspaces, which serve no repository: listed and made here, and each one opened as a scope below.
    if (url.pathname === "/api/workspaces") {
      if (request.method === "POST")
        return request
          .json()
          .catch(() => ({}))
          .then((body: { id?: unknown }) => {
            const id = typeof body.id === "string" ? body.id : `ws-${workspaces.length + 1}`;
            if (!workspaces.some((each) => each.id === id))
              workspaces.unshift({ id, title: "New workspace" });
            return json({
              workspace: { id, title: "New workspace", url: `/ws/${id}?open=primary` },
            });
          });
      return json({
        workspaces: workspaces.map((each) => ({ ...each, url: `/ws/${each.id}?open=primary` })),
        ...(mode.served ? { repository: { name: "acme/web", url: "/repo/chat/1" } } : {}),
      });
    }
    // Deleting one: it leaves the list, and none of its routes answers; one already gone is not found.
    const deleting = /^\/api\/workspaces\/([^/]+)\/?$/u.exec(url.pathname);
    if (deleting !== null && request.method === "DELETE") {
      const at = workspaces.findIndex((each) => each.id === deleting[1]);
      if (at === -1) return json({ error: "Not found" }, 404);
      if (mode.workspaceDelete === "refused")
        return json({ error: "The workspace could not be deleted right now." }, 500);
      workspaces.splice(at, 1);
      workspacePrimaryBots.delete(deleting[1]!);
      return json({ deleted: true });
    }
    const space = /^\/api\/workspaces\/([^/]+)(\/.*)$/u.exec(url.pathname);
    if (space !== null && !workspaces.some((each) => each.id === space[1]))
      return json({ error: "Not found" }, 404);
    if (space !== null && space[2] === "/primary-bot") {
      const scope = space[1]!;
      if (request.method === "GET") {
        const answer = () => json({ conversationId: workspacePrimaryBots.get(scope) ?? 1 });
        if (mode.primary !== "hold") return answer();
        return new Promise<void>((release) => primaryHeld.push(release)).then(answer);
      }
      if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
      return request.json().then(({ conversationId }) => {
        const bot = personChats.find(({ id }) => id === conversationId && !deletedChats.has(id));
        if (
          conversationId !== 1 &&
          (bot === undefined || bot.archived || bot.members !== undefined)
        )
          return json({ ok: false, error: "Choose an active bot from this workspace." }, 400);
        if (conversationId === 1) workspacePrimaryBots.delete(scope);
        else workspacePrimaryBots.set(scope, conversationId);
        for (const socket of sockets)
          if (socket.data.workspace === scope)
            send(socket, { type: "session.snapshot", session: sessionOf(socket) });
        return json({ ok: true, conversationId });
      });
    }
    if (space !== null && space[2] === "/sessions")
      return json({
        sessions: [{ id: "repo", title: "New workspace", repo: "", activeAt: 2000 }],
      });
    const apiPath = space === null ? url.pathname : "/api" + space[2];
    if (apiPath === "/api/voice-notes" && request.method === "POST") {
      received.set("voice-notes", (received.get("voice-notes") ?? 0) + 1);
      return request.arrayBuffer().then((body) => {
        const conversationId = Number(url.searchParams.get("conversationId"));
        lastVoice = {
          type: (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim(),
          bytes: body.byteLength,
          requestId: url.searchParams.get("requestId") ?? "",
        };
        if (mode.voice === "unavailable")
          return json({ ok: false, error: "Voice notes are not set up for this workspace." }, 422);
        if (body.byteLength === 0)
          return json({ ok: false, error: "That recording is empty." }, 422);
        voiceNotes += 1;
        const author = url.searchParams.get("username") ?? "kim";
        const seconds =
          Math.max(1, Math.round(Number(url.searchParams.get("durationMs")) / 1000)) || 42;
        // The Worker's entry for a voice note: the person's words, the note's length, and where the recording is kept.
        const at = Date.now();
        for (const socket of sockets) {
          socket.data.next += 1;
          append(socket, conversationId, {
            id: 700 + voiceNotes,
            conversationId,
            kind: "app.person-input",
            data: {
              author,
              text: VOICE_TRANSCRIPT,
              images: [],
              at,
              voice: { seconds, path: `voice/note-${voiceNotes}.wav` },
            },
            model: [{ role: "user", content: `[${author}]\n${VOICE_TRANSCRIPT}`, timestamp: at }],
          });
        }
        return json({ ok: true, submissionId: 1 });
      });
    }
    if (apiPath === "/api/config") {
      // The Worker's own answers: the settings a workspace may hold, and the ones a person set, refused when they cannot
      // be read.
      if (request.method === "GET") {
        return json({
          file:
            configFile.problem === ""
              ? { keys: configFile.keys }
              : { keys: [], problem: configFile.problem },
          ...(configOverride === null
            ? {}
            : {
                override: {
                  text: configOverride.text,
                  by: configOverride.by,
                  at: configOverride.at,
                  keys: overrideKeys(configOverride.text),
                },
              }),
        });
      }
      if (request.method === "DELETE") {
        configOverride = null;
        for (const socket of sockets)
          send(socket, {
            type: "session.snapshot",
            session: { conversations: conversationsOf(socket.data.id) },
          });
        return json({ ok: true });
      }
      if (request.method === "PUT") {
        return request.json().then((body: { text?: string }) => {
          const text = typeof body.text === "string" ? body.text : "";
          if (text.includes("record: [")) {
            return json(
              {
                ok: false,
                error: "settings: Flow sequence in block collection must be inside brackets",
              },
              400,
            );
          }
          if (text.includes("merge:")) {
            return json(
              {
                ok: false,
                error:
                  "settings: \`merge\` is not a setting; the settings are maxDailySpend, record",
              },
              400,
            );
          }
          configOverride = { text, by: "kim", at: 1_700_000_100_000 };
          for (const socket of sockets)
            send(socket, {
              type: "session.snapshot",
              session: {
                conversations: conversationsOf(socket.data.id),
                config: { keys: overrideKeys(text), by: configOverride.by, at: configOverride.at },
              },
            });
          return json({ ok: true, keys: overrideKeys(text) });
        });
      }
      return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
    }
    if (apiPath === "/api/spend") {
      // The Worker's own answers: the week's use against the pool, and a write that every socket hears of.
      const written = () => {
        for (const socket of sockets) send(socket, { type: "session.spend", spend: spendUsage() });
        return json({ ok: true, spend: spendUsage() });
      };
      if (request.method === "GET") return json(spendUsage());
      if (request.method === "DELETE") {
        spendPool = null;
        return written();
      }
      if (request.method === "PUT") {
        return request.json().then((body: { usd?: unknown }) => {
          if (typeof body.usd !== "number") {
            return json({ error: "the weekly pool needs `usd`, a number of US dollars" }, 400);
          }
          if (!Number.isFinite(body.usd) || body.usd < 0 || body.usd > 100_000) {
            return json(
              {
                ok: false,
                error: "the weekly pool must be a number of US dollars from 0 to 100000",
              },
              400,
            );
          }
          spendPool = body.usd;
          return written();
        });
      }
      return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
    }
    if (apiPath === "/api/apps" || apiPath.startsWith("/api/apps/"))
      return appsAnswer(request, apiPath);
    // The workspace's webhook routines, as src/trigger-routes.ts lists and deletes them.
    if (apiPath === "/api/triggers" && request.method === "GET") return json({ triggers: hooks });
    const hookPath = /^\/api\/triggers\/([^/]+)$/u.exec(apiPath);
    if (hookPath !== null && request.method === "DELETE") {
      const before = hooks.length;
      hooks = hooks.filter((each) => each.id !== decodeURIComponent(hookPath[1]!));
      return hooks.length < before
        ? json({ deleted: true })
        : json({ error: "No such trigger" }, 404);
    }
    if (apiPath.startsWith("/api/computer/")) return computerAnswer(request, apiPath);
    // An embedded page's signed-in open redirects to its grant, as src/pages-route.ts answers it behind the sign-in.
    const pageOpen = /^\/api\/pages\/(p\d+)$/.exec(apiPath);
    const opening =
      pageOpen === null
        ? undefined
        : library.find((each) => each.id === pageOpen[1] && each.embed === true);
    if (opening !== undefined && request.method === "GET")
      return new Response(null, {
        status: 303,
        headers: { ...cors, Location: embeddedGrant(opening) },
      });
    if (apiPath === "/api/machine" || apiPath.startsWith("/api/machine/"))
      return machineAnswer(request, apiPath);
    if (apiPath === "/api/identity") {
      received.set("identity", (received.get("identity") ?? 0) + 1);
      return mode.identity === ""
        ? json({ error: "No signed-in identity" }, 404)
        : json({ username: mode.identity });
    }
    if (apiPath === "/api/sessions") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      if (mode.sessions === "redirect")
        return new Response(null, {
          status: 302,
          headers: { ...cors, location: "/cdn-cgi/access/login" },
        });
      if (mode.sessions === "broken") return json({ error: "broken" }, 500);
      return json({
        sessions: mode.served
          ? [
              {
                id: "repo",
                // What the agent named the session after the work it is for, and the repository it serves.
                title: SESSION_TITLE,
                repo: mode.scenario === "s-long-repo" ? LONG_REPO : "acme/web",
                activeAt: 2000,
                url: "/repo/chat/1",
              },
            ]
          : [],
      });
    }
    const match = /^\/api\/sessions\/([^/]+)$/.exec(apiPath);
    if (match !== null) {
      if (mode.offline) return json({ error: "offline" }, 503);
      if (mode.socket === "stall") return new Promise<Response>(() => {});
      // Only the repository's session exists, and only while a repository is served.
      // A workspace the person made opens as well, served or not: it serves no repository.
      if (match[1] !== "repo" || (!mode.served && space === null))
        return json({ error: "No such session" }, 404);
      const username = url.searchParams.get("username") ?? "";
      const connection = (connections.get(mode.scenario) ?? 0) + 1;
      connections.set(mode.scenario, connection);
      if (
        srv.upgrade(request, {
          data: {
            id: mode.scenario,
            workspace: space?.[1] ?? "",
            username,
            fromEntryId: Number(url.searchParams.get("fromEntryId")) || undefined,
            entries: new Map(),
            next: 0,
            connection,
            silent: mode.socket === "silent",
            phone: presentedToken,
          },
        })
      )
        return undefined;
      return json({ error: "WebSocket upgrade required" }, 426);
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(socket) {
      if (mode.socket === "flap") {
        socket.close(1001, "going away");
        return;
      }
      sockets.add(socket);
      usernames.add(socket.data.username);
      // A silent connection is open and says nothing, as one whose network stopped delivering is: the app's own
      // handshake gives up on it and its own retry opens another, which speaks once the socket is "ok" again.
      if (socket.data.silent) return;
      connect(socket);
    },
    message(socket, raw) {
      if (socket.data.silent) return;
      handle(socket, String(raw));
    },
    close(socket) {
      sockets.delete(socket);
    },
  },
});
console.log("fixture backend on", server.port);
