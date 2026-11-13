// The fixture backend `bun exact.mjs test web` runs: fixed sessions and fixed session sockets speaking the session
// protocol (src/protocol.ts), no real network. The tests steer it through /test/*:
//   POST /test/mode {"auth": bool, "identity": string, "offline": bool, "reset": bool}
//        reset: back to the defaults, and forget what clients sent.
//        auth: demand a device token, as the Worker does when Cloudflare Access is absent.
//        identity: the name GET /api/identity answers with, "kim" at first ("" answers 404).
//        offline: close every socket and refuse new ones until it is false.
//   POST /test/typing {"usernames": [...]}  another person's typing, to every open socket.
//   POST /test/finish                       the streamed answer of session s-stream is committed.
//   GET  /test/sockets/<n>                  200 only while exactly n sockets are open, else 409.
//   GET  /test/typing/<true|false>          200 only when the last presence.typing frame a client sent says so.
//   GET  /test/username/<name>              200 only when a socket was opened with ?username=<name>.
const PORT = Number(process.env.PORT ?? 4801);
const TOKEN = "pst_fixture";
// Signed in as kim unless a test says otherwise, as behind Cloudflare Access.
const defaults = { auth: false, identity: "kim", offline: false };
const mode = { ...defaults };
let lastTyping: boolean | undefined;
const usernames = new Set<string>();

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
const user = (id: number, conversationId: number, content: string) => ({
  id,
  conversationId,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: 1 }],
});
const message = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage,
  stopReason: "stop",
  timestamp: 2,
});
const assistant = (id: number, conversationId: number, text: string) => ({
  id,
  conversationId,
  kind: "pi.assistant",
  model: [message(text)],
});

type Data = { id: string; username: string; entries: Map<number, number>; next: number };
type Socket = Bun.ServerWebSocket<Data>;
const sockets = new Set<Socket>();
const send = (socket: Socket, value: unknown): void => socket.send(JSON.stringify(value));

/** A conversation's view as a socket sends it on connect or when the conversation is opened. */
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
  socket.data.entries.set(conversationId, entries.length);
  return { conversation: { id: conversationId }, entries, docs };
};

const conversationsOf = (id: string): { id: number }[] =>
  id === "s-multi" ? [{ id: 1 }, { id: 2 }] : [{ id: 1 }];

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
    session: { conversations: conversationsOf(socket.data.id) },
  });
  send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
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
  const result = { type: "command.result", command: command.type, requestId: command.requestId };
  if (command.type === "conversation.open") {
    send(socket, {
      type: "conversation.view",
      conversationId: command.conversationId,
      view: view(socket, command.conversationId),
    });
    send(socket, { ...result, ok: true });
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
        .then((body: { auth?: boolean; identity?: string; offline?: boolean; reset?: boolean }) => {
          if (body.reset === true) {
            Object.assign(mode, defaults);
            lastTyping = undefined;
            usernames.clear();
          }
          if (body.auth !== undefined) mode.auth = body.auth;
          if (body.identity !== undefined) mode.identity = body.identity;
          if (body.offline !== undefined) mode.offline = body.offline;
          if (mode.offline) for (const socket of sockets) socket.close(1001, "going away");
          return json({ ok: true });
        });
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
    if (url.pathname.startsWith("/api/") && mode.auth && !bearer)
      return json({ error: "unauthorized" }, 401);
    if (url.pathname === "/api/identity")
      return mode.identity === ""
        ? json({ error: "No signed-in identity" }, 404)
        : json({ username: mode.identity });
    if (url.pathname === "/api/sessions") {
      if (request.method === "POST")
        return json({ sessionId: "s-new", url: "/sessions/s-new" }, 201);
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
      const username = url.searchParams.get("username") ?? "";
      if (srv.upgrade(request, { data: { id: match[1]!, username, entries: new Map(), next: 0 } }))
        return undefined;
      return json({ error: "WebSocket upgrade required" }, 426);
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(socket) {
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
