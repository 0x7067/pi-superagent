// Drives a superagent through its chat socket and prints the transcripts.
// Usage: AGENT_URL=https://... ADMIN_TOKEN=... node scripts/live-chat.mjs "prompt" ["follow-up prompt" ...]
// WORKSPACE=<uuid> drives a workspace a person created instead of the served repository's.
// ADMIN_TOKEN is the admin token or a device token. Cloudflare Access lets the socket's path through untouched, so the
// Worker checks the token itself, with or without Access in front.
const base = process.env.AGENT_URL;
const token = process.env.ADMIN_TOKEN;
const prompts = process.argv.slice(2);
if (!base || !token || prompts.length === 0) {
  throw new Error(
    "AGENT_URL, ADMIN_TOKEN (the admin token or a device token) and a prompt are required",
  );
}
const deadline = Date.now() + Number(process.env.TIMEOUT_MS ?? 420_000);

// A scope holds one session, kept under "repo": the served repository's, or the workspace's.
const sessionId = "repo";
const workspace = process.env.WORKSPACE;
const scope = workspace ? `/api/workspaces/${workspace}` : "/api";
console.log(workspace ? `workspace ${workspace}` : `session ${sessionId}`);

// A browser's WebSocket sends no Authorization header, so the Worker reads the token from the query.
const socket = new WebSocket(
  `${base.replace(/^http/, "ws")}${scope}/sessions/${sessionId}?username=verify&token=${encodeURIComponent(token)}`,
);
const pending = new Map();
const children = new Set();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.type === "command.result") pending.get(message.requestId)?.(message);
  if (message.type === "conversation.created") children.add(message.conversation.id);
  if (message.type === "error") console.log("server error:", JSON.stringify(message.error));
});
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", () => reject(new Error("socket failed")), { once: true });
});
// The session admits a prompt once per request id and answers a repeated id with the first result, so each run needs
// ids of its own: a second run that reused `verify-1` would have its prompt taken as the first run's.
const run = crypto.randomUUID();
let sequence = 0;
const command = (body) =>
  new Promise((resolve, reject) => {
    const requestId = `verify-${run}-${++sequence}`;
    pending.set(requestId, (result) =>
      result.ok ? resolve(result) : reject(new Error(JSON.stringify(result.error))),
    );
    socket.send(JSON.stringify({ ...body, requestId }));
  });
const textOf = (message) =>
  typeof message.content === "string"
    ? message.content
    : message.content
        .map((part) =>
          part.type === "text"
            ? part.text
            : part.type === "toolCall"
              ? `<call ${part.name} ${JSON.stringify(part.arguments).slice(0, 400)}>`
              : "",
        )
        .join("");
const entries = async (conversationId, minEntryId) =>
  (
    await command({
      type: "conversation.entries",
      conversationId,
      ...(minEntryId === undefined ? {} : { minEntryId }),
      order: "ascending",
      limit: 100,
    })
  ).page.items;
const lines = (items) =>
  items.flatMap((entry) =>
    (entry.model ?? []).map((message) => `${message.role}: ${textOf(message).slice(0, 1500)}`),
  );

// A person talks in the main conversation and nowhere else: the run writes there and reads what follows its start.
const conversationId = 1;
const newest = (
  await command({ type: "conversation.entries", conversationId, order: "descending", limit: 1 })
).page.items[0];
const start = newest === undefined ? undefined : newest.id + 1;
let printed = 0;
// Where the previous prompt's own message stands, so each prompt finds its own after it.
let from = 0;
for (const prompt of prompts) {
  await command({ type: "prompt.submit", conversationId, content: prompt });
  // The session stores the prompt under the run's name; a busy conversation queues it behind a turn already running.
  const own = lines([{ model: [{ role: "user", content: `[verify]\n${prompt}` }] }])[0];
  // Done when the main agent has answered a subagent's final report, or answered directly without spawning, after this
  // prompt's own message: a turn that ran before it is someone else's.
  for (;;) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the main agent");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const transcript = lines(await entries(conversationId, start));
    for (const line of transcript.slice(printed)) console.log(`[main] ${line}`);
    printed = transcript.length;
    const at = transcript.indexOf(own, from);
    if (at === -1) continue;
    const turn = transcript.slice(at);
    const last = turn.at(-1) ?? "";
    const spawned = turn.some((line) => line.includes("<call subagent_spawn"));
    const reports = turn.filter((line) =>
      /^user: \[\w+ \[subagent|^user: \[subagent .*\] (done|failed)/.test(line),
    ).length;
    const spawns = turn.filter((line) => line.includes("<call subagent_spawn")).length;
    if (
      last.startsWith("assistant: ") &&
      !last.includes("<call ") &&
      (!spawned || reports >= spawns)
    ) {
      from = at + 1;
      break;
    }
  }
}
for (const child of children) {
  console.log(`\n--- subagent conversation ${child}`);
  for (const line of lines(await entries(child))) console.log(`[sub ${child}] ${line}`);
}
socket.close();
