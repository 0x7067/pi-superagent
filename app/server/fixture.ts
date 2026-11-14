// The fixture backend `bun exact.mjs test web` runs: fixed sessions and fixed session sockets speaking the session
// protocol (src/protocol.ts), no real network. The tests steer it through /test/*:
//   POST /test/mode {"auth": bool, "cookie": bool, "identity": string, "offline": bool, "deaf": bool, "tokens": string,
//                    "sessions": string, "socket": string, "reset": bool}
//        reset: back to the defaults, and forget what clients sent.
//        auth: demand a device token, as the Worker does when Cloudflare Access is absent.
//        cookie: behind Cloudflare Access: demand the cookie "CF_Authorization" on every API request and socket, and refuse a
//          bearer token or ?token= (the Worker never reads one there). The Exact web test harness serves the page from
//          another origin than this fixture, and a page's fetch sends no cookie across origins, so the page cannot carry one.
//        sessions: how GET /api/sessions answers: "ok", "redirect" (302 to the Access sign-in, as when the cookie expired)
//          or "broken" (500).
//        socket: how a session socket is taken: "ok", "flap" (accepted, then closed at once) or "stall" (the handshake
//          never completes).
//        identity: the name GET /api/identity answers with, "kim" at first ("" answers 404).
//        offline: close every socket and refuse new ones until it is false.
//        deaf: ignore every command a client sends (a drop before the server read it) until it is false.
//        tokens: what POST /api/tokens answers: "ok" (a token, "pst_minted_<n>" for the nth since the reset), "forbidden" (403) or "disabled" (404), as the Worker does,
//          or "broken" (500 with no JSON body).
//   POST /test/typing {"usernames": [...]}  another person's typing, to every open socket.
//   POST /test/finish                       the streamed answer of session s-stream is committed.
//   GET  /test/sockets/<n>                  200 only while exactly n sockets are open, else 409.
//   GET  /test/typing/<true|false>          200 only when the last presence.typing frame a client sent says so.
//   GET  /test/username/<name>              200 only when a socket was opened with ?username=<name>.
//   GET  /test/received/<type>/<n>          200 only when exactly n commands of that type were read since the reset; the type
//                                           "identity" counts the GET /api/identity requests.
//   GET  /test/credentials/<n>              200 only when exactly n API requests or sockets carried a bearer token (an
//                                           Authorization header or ?token=) since the reset.
// Sessions with tools: s-tools holds a request with a finished result, a failed one with diagnostics, a call with no result and
// no run to answer it, and a result without its request; s-toolrun has a run in flight, with a call running, one done and
// one waiting.
// s-zone holds three user and assistant entries at 2023-11-04 20:00, 2023-11-14 22:15 and 2023-11-15 00:10 UTC.
// s-dupe holds one assistant entry whose two tool calls share an id.
// Sessions with every kind of entry (s-kinds), and a run in flight with a retry and queued messages (s-queue).
// Work items: s-work holds a main conversation and six work items (queued, running, done, needs-human, failed, closed), two
// proposals and a grant, in session.snapshot. POST /test/work {"phase": "later"} sends session.work-items in which the
// needs-human item runs and the proposals are gone ("first" sends the first list again).
//   GET /test/prompt/<conversationId>/<encoded text>  200 only when the last prompt.submit says so.
//   GET /test/opened/<conversationId>                 200 only when the last conversation.open names it.
//   GET /test/forked/<conversationId>/<entryId>       200 only when the last conversation.fork names them; a fork answers
//                                                     with conversation 3, as a new conversation does.
// Activity: s-activity holds a nested task graph of nine tasks in session.snapshot, every state and blocked reason among
// them. POST /test/activity {"tasks": "none"} sends session.activity with no task ("graph" sends the graph again).
// Sessions with history: s-history opens on its newest entries, with older ones to load; s-gap opens on its oldest
// two and, after a reconnect, on its newest, leaving the entries between as a gap to fill.
const PORT = Number(process.env.PORT ?? 4801);
const TOKEN = "pst_fixture";
// Signed in as kim unless a test says otherwise, as behind Cloudflare Access.
const defaults = {
  auth: false,
  cookie: false,
  identity: "kim",
  offline: false,
  deaf: false,
  tokens: "ok",
  sessions: "ok",
  socket: "ok",
};
const mode = { ...defaults };
let lastTyping: boolean | undefined;
const usernames = new Set<string>();
let lastPrompt: string | undefined;
let lastOpened: number | undefined;
let lastForked: string | undefined;
const received = new Map<string, number>();
let credentials = 0;
// How many device tokens were minted since the reset: each answer is another token, so a test tells an old one from a new one.
let minted = 0;
// How many sockets each session opened since the reset, so s-gap can differ between its first and its next.
const connections = new Map<string, number>();

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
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
// Entries are stamped a minute apart from a fixed instant (2023-11-14 22:13:20 UTC), long before any test runs, so the
// transcript's times are fixed: an entry's id says its time.
const stamp = (id: number): number => 1_700_000_000_000 + id * 60_000;
const user = (id: number, conversationId: number, content: string) => ({
  id,
  conversationId,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: stamp(id) }],
});
const message = (text: string, at = 2) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage,
  stopReason: "stop",
  timestamp: stamp(at),
});
const assistant = (id: number, conversationId: number, text: string) => ({
  id,
  conversationId,
  kind: "pi.assistant",
  model: [message(text, id)],
});
type Call = { id: string; name: string; arguments: Record<string, unknown> };
/** An assistant entry that calls tools: its text (maybe none), then the calls. */
const requesting = (id: number, text: string, calls: Call[]) => ({
  id,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    {
      ...message(text, id),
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
  username: string;
  entries: Map<number, number>;
  next: number;
  connection: number;
};
type Socket = Bun.ServerWebSocket<Data>;
const sockets = new Set<Socket>();
const send = (socket: Socket, value: unknown): void => socket.send(JSON.stringify(value));

/** A conversation's view as a socket sends it on connect or when the conversation is opened. */
const view = (socket: Socket, conversationId: number): unknown => {
  let entries: unknown[] =
    socket.data.id === "s-new"
      ? []
      : conversationId === 2
        ? [
            user(2, 2, "Question in the second conversation"),
            assistant(3, 2, "Answer in the second conversation"),
          ]
        : conversationId > 2
          ? []
          : [user(2, 1, "Hello agent"), assistant(3, 1, "Hello, I am here.")];
  const docs: Record<string, unknown> = {};
  if (socket.data.id === "s-stream" && conversationId === 1) {
    entries = [user(2, 1, "Run the work")];
    docs["pi.live"] = {
      run: { taskId: 5, inputs: [2], turns: 0 },
      generation: { attempt: 1, message: message("Working on it") },
    };
  }
  if (socket.data.id === "s-failed" && conversationId === 1) {
    docs["pi.live"] = {
      runFailure: { taskId: 5, reason: "model_error", detail: "quota exceeded" },
    };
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
  let before: number | undefined;
  if (socket.data.id === "s-history" && conversationId === 1) {
    entries = range(20, 21);
    before = 19;
  }
  if (socket.data.id === "s-gap" && conversationId === 1) {
    entries = socket.data.connection === 1 ? range(2, 3) : range(20, 21);
    before = socket.data.connection === 1 ? undefined : 19;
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

const conversationsOf = (id: string): { id: number }[] =>
  id === "s-multi"
    ? [{ id: 1 }, { id: 2 }]
    : id === "s-work"
      ? [1, 2, 3, 4, 5, 6, 7].map((conversation) => ({ id: conversation }))
      : [{ id: 1 }];

const grant = { source: "github", by: "kim", strength: "explicit", allowedBy: "writer" };
const workItems = (phase: "first" | "later"): unknown[] => [
  {
    id: "12",
    conversationId: 2,
    issue: 12,
    title: "Fix login",
    repo: "acme/web",
    status: "running",
    prUrl: "https://github.com/acme/web/pull/40",
    grant,
  },
  {
    id: "13",
    conversationId: 3,
    issue: 13,
    title: "Add search",
    repo: "acme/web",
    status: "queued",
  },
  {
    id: "14",
    conversationId: 4,
    issue: 14,
    title: "Write docs",
    repo: "acme/web",
    status: "done",
    prUrl: "https://github.com/acme/web/pull/41",
  },
  {
    id: "15",
    conversationId: 5,
    issue: 15,
    title: "Billing bug",
    repo: "acme/web",
    status: phase === "first" ? "needs-human" : "running",
    grant: { source: "slack", by: "ada", strength: "inferred", allowedBy: "allow" },
  },
  { id: "c6", conversationId: 6, title: "Tidy the chat", repo: "acme/web", status: "failed" },
  // A repository and a pull request address the view must not link: the server's strings are not trusted to be addresses.
  {
    id: "16",
    conversationId: 7,
    issue: 16,
    title: "Old idea",
    repo: "../../x/y",
    status: "closed",
    prUrl: "javascript:alert(1)",
  },
  ...(phase === "first"
    ? [
        {
          id: "17",
          conversationId: 1,
          issue: 17,
          title: "Rate limit",
          repo: "acme/web",
          status: "proposed",
          plan: "Add a limiter to the API.",
        },
        {
          id: "s-1",
          conversationId: 1,
          title: "Slack idea",
          repo: "acme/web",
          status: "proposed",
          plan: "Look into the report.",
        },
      ]
    : []),
];

const task = (id: number, conversationId: number, fields: object): unknown => ({
  id,
  kind: `kind-${id}`,
  conversationId,
  background: false,
  abortRequested: false,
  conversations: [],
  ...fields,
});
/** Nine tasks: 1 owns 2 and 3; 3 owns conversation 4, so 4 nests under it; 4 owns 5 and 6; 6 owns 7 and 8; 9 stands alone. */
const activityGraph = (): unknown => ({
  tasks: Object.fromEntries(
    [
      task(1, 1, { conversations: [2], state: { status: "running", phase: "turn" } }),
      task(2, 2, { owner: 1, background: true, state: { status: "pending", phase: "queued" } }),
      task(3, 3, {
        owner: 1,
        conversations: [4],
        state: { status: "sleeping", phase: "backoff", until: 1_700_003_600_000 },
      }),
      task(4, 4, { state: { status: "waiting", phase: "wait", on: [5, 6], policy: "failFast" } }),
      task(5, 5, {
        owner: 4,
        abortRequested: true,
        blocked: "missing_task",
        state: { status: "completing", outcome: "failed" },
      }),
      task(6, 6, {
        owner: 4,
        conversations: [7, 8],
        state: { status: "waiting", phase: "wait", on: [7], policy: "allSettled" },
      }),
      task(7, 7, { owner: 6, blocked: "task_too_old", state: { status: "pending", phase: "go" } }),
      task(8, 8, {
        owner: 6,
        blocked: "migration_failed",
        state: { status: "running", phase: "go" },
      }),
      task(9, 1, { state: { status: "running", phase: "tick" } }),
    ].map((each) => [String((each as { id: number }).id), each]),
  ),
});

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

const connect = (socket: Socket): void => {
  send(socket, {
    type: "session.snapshot",
    session: {
      conversations: conversationsOf(socket.data.id),
      ...(socket.data.id === "s-work" ? { workItems: workItems("first") } : {}),
      ...(socket.data.id === "s-activity" ? { activity: activityGraph() } : {}),
    },
  });
  send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
  // Session s-alpha streams one more answer once connected.
  if (socket.data.id === "s-alpha") append(socket, 1, assistant(4, 1, "Streamed reply."));
  // A session made through the API says something of its own.
  if (socket.data.id === "s-new") append(socket, 1, assistant(2, 1, "The new session is ready."));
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
  if (command.type === "conversation.entries") {
    // A page of the stored entries 2 to 21 in the range asked for, as many as the limit allows.
    const from = Math.max(2, command.minEntryId ?? 2);
    const to = Math.min(21, command.maxEntryId ?? 21);
    const all = from > to ? [] : range(from, to);
    const ordered = command.order === "ascending" ? all : all.reverse();
    const items = ordered.slice(0, command.limit);
    send(socket, {
      ...result,
      ok: true,
      page: { items, ...(ordered.length > items.length ? { next: { more: true } } : {}) },
    });
  } else if (command.type === "conversation.open") {
    lastOpened = command.conversationId;
    send(socket, {
      type: "conversation.view",
      conversationId: command.conversationId,
      view: view(socket, command.conversationId),
    });
    send(socket, { ...result, ok: true });
  } else if (command.type === "conversation.fork") {
    lastForked = `${command.conversationId}/${command.entryId}`;
    const id = 3;
    send(socket, {
      type: "conversation.created",
      conversation: { id, parent: { conversationId: command.conversationId, at: command.entryId } },
    });
    send(socket, { type: "conversation.view", conversationId: id, view: view(socket, id) });
    send(socket, { ...result, ok: true, conversationId: id });
  } else if (command.type === "conversation.create") {
    const id = 3;
    send(socket, { type: "conversation.created", conversation: { id } });
    send(socket, { type: "conversation.view", conversationId: id, view: view(socket, id) });
    send(socket, { ...result, ok: true, conversationId: id });
  } else if (command.type === "prompt.submit") {
    if (command.content === "fail") {
      send(socket, {
        ...result,
        ok: false,
        error: { code: "busy", message: "The agent is busy." },
      });
      return;
    }
    lastPrompt = `${command.conversationId}/${command.content}`;
    socket.data.next += 1;
    append(
      socket,
      command.conversationId,
      user(100 + socket.data.next, command.conversationId, command.content),
    );
    send(socket, { ...result, ok: true, submissionId: 1 });
  }
};

const server = Bun.serve<Data>({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(request, srv) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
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
            reset?: boolean;
          }) => {
            if (body.reset === true) {
              Object.assign(mode, defaults);
              lastTyping = undefined;
              usernames.clear();
              received.clear();
              lastPrompt = undefined;
              lastOpened = undefined;
              lastForked = undefined;
              connections.clear();
              credentials = 0;
              minted = 0;
            }
            if (body.cookie !== undefined) mode.cookie = body.cookie;
            if (body.sessions !== undefined) mode.sessions = body.sessions;
            if (body.socket !== undefined) mode.socket = body.socket;
            if (body.deaf !== undefined) mode.deaf = body.deaf;
            if (body.tokens !== undefined) mode.tokens = body.tokens;
            if (body.auth !== undefined) mode.auth = body.auth;
            if (body.identity !== undefined) mode.identity = body.identity;
            if (body.offline !== undefined) mode.offline = body.offline;
            if (mode.offline) for (const socket of sockets) socket.close(1001, "going away");
            return json({ ok: true });
          },
        );
    }
    if (url.pathname === "/test/typing" && request.method === "POST") {
      return request.json().then((body: { usernames: string[] }) => {
        for (const socket of sockets)
          send(socket, { type: "presence.typing", conversationId: 1, usernames: body.usernames });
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
    if (url.pathname === "/test/work" && request.method === "POST") {
      return request.json().then((body: { phase: "first" | "later" }) => {
        for (const socket of sockets)
          send(socket, { type: "session.work-items", workItems: workItems(body.phase) });
        return json({ ok: true });
      });
    }
    if (url.pathname === "/test/activity" && request.method === "POST") {
      return request.json().then((body: { tasks: "none" | "graph" }) => {
        const activity = body.tasks === "none" ? { tasks: {} } : activityGraph();
        for (const socket of sockets) send(socket, { type: "session.activity", activity });
        return json({ ok: true });
      });
    }
    const prompted = /^\/test\/prompt\/(.+)$/.exec(url.pathname);
    if (prompted !== null && request.method === "GET") {
      const holds = lastPrompt === decodeURIComponent(prompted[1]!);
      return json({ holds }, holds ? 200 : 409);
    }
    const opened = /^\/test\/opened\/(\d+)$/.exec(url.pathname);
    if (opened !== null && request.method === "GET") {
      const holds = lastOpened === Number(opened[1]);
      return json({ holds }, holds ? 200 : 409);
    }
    const forked = /^\/test\/forked\/(\d+\/\d+)$/.exec(url.pathname);
    if (forked !== null && request.method === "GET") {
      const holds = lastForked === forked[1];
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
    const bearer =
      request.headers.get("authorization") === `Bearer ${TOKEN}` ||
      url.searchParams.get("token") === TOKEN;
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
      return json({ token: `pst_minted_${minted}`, expiresAt: 1_900_000_000 });
    }
    if (url.pathname === "/api/identity") {
      received.set("identity", (received.get("identity") ?? 0) + 1);
      return mode.identity === ""
        ? json({ error: "No signed-in identity" }, 404)
        : json({ username: mode.identity });
    }
    if (url.pathname === "/api/sessions") {
      if (request.method === "POST")
        return json({ sessionId: "s-new", url: "/sessions/s-new" }, 201);
      if (mode.sessions === "redirect")
        return new Response(null, {
          status: 302,
          headers: { ...cors, location: "/cdn-cgi/access/login" },
        });
      if (mode.sessions === "broken") return json({ error: "broken" }, 500);
      return json({
        sessions: [
          { id: "s-alpha", title: "Alpha work", activeAt: 2000, url: "/sessions/s-alpha" },
          { id: "s-beta", title: "Beta work", activeAt: 1000, url: "/sessions/s-beta" },
        ],
      });
    }
    const match = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (match !== null) {
      if (mode.offline) return json({ error: "offline" }, 503);
      if (mode.socket === "stall") return new Promise<Response>(() => {});
      const username = url.searchParams.get("username") ?? "";
      const connection = (connections.get(match[1]!) ?? 0) + 1;
      connections.set(match[1]!, connection);
      if (
        srv.upgrade(request, {
          data: { id: match[1]!, username, entries: new Map(), next: 0, connection },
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
      connect(socket);
    },
    message(socket, raw) {
      handle(socket, String(raw));
    },
    close(socket) {
      sockets.delete(socket);
    },
  },
});
console.log("fixture backend on", server.port);
