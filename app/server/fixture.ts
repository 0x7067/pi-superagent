// The fixture backend `bun exact.mjs test web` runs: fixed sessions and one fixed session socket, no real network.
// POST /test/mode {"auth": true} makes it demand a device token, as the Worker does when Cloudflare Access is absent.
const PORT = Number(process.env.PORT ?? 4801);
const TOKEN = "pst_fixture";
let auth = false;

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
const user = (id: number, content: string) => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: 1 }],
});
const assistant = (id: number, text: string) => ({
  id,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "faux",
      provider: "faux",
      model: "faux",
      usage,
      stopReason: "stop",
      timestamp: 2,
    },
  ],
});

/** The frames a session sends on connect: its snapshot, the root conversation's view, then one streamed operation. */
const frames = (): string[] => [
  JSON.stringify({ type: "session.snapshot", session: { conversations: [{ id: 1 }] } }),
  JSON.stringify({
    type: "conversation.view",
    conversationId: 1,
    view: {
      conversation: { id: 1 },
      entries: [user(2, "Hello agent"), assistant(3, "Hello, I am here.")],
      docs: {},
    },
  }),
  JSON.stringify({
    type: "conversation.ops",
    conversationId: 1,
    ops: [["p", ["entries"], 2, 0, [assistant(4, "Streamed reply.")]]],
  }),
];

const server = Bun.serve<{ id: string }>({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(request, srv) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/test/mode" && request.method === "POST") {
      return request.json().then((body: { auth?: boolean }) => {
        auth = body.auth === true;
        return json({ ok: true });
      });
    }
    const bearer =
      request.headers.get("authorization") === `Bearer ${TOKEN}` ||
      url.searchParams.get("token") === TOKEN;
    if (url.pathname.startsWith("/api/") && auth && !bearer)
      return json({ error: "unauthorized" }, 401);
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
      if (srv.upgrade(request, { data: { id: match[1]! } })) return undefined;
      return json({ error: "WebSocket upgrade required" }, 426);
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(socket) {
      for (const frame of frames()) socket.send(frame);
      // The session `s-closing` loses its connection once it has said its piece.
      if (socket.data.id === "s-closing") setTimeout(() => socket.close(1001, "going away"), 200);
    },
    message() {},
  },
});
console.log("fixture backend on", server.port);
