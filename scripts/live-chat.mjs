// Drives a deployed superagent through its chat socket and prints the transcripts.
// Usage: AGENT_URL=https://... node scripts/live-chat.mjs "prompt" ["follow-up prompt" ...]
// Credentials: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (a Cloudflare Access service token) when Access is in
// front of the Worker, otherwise ADMIN_TOKEN.
const base = process.env.AGENT_URL;
const token = process.env.ADMIN_TOKEN;
const access = process.env.CF_ACCESS_CLIENT_ID
  ? {
      "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET ?? "",
    }
  : undefined;
const prompts = process.argv.slice(2);
if (!base || (!token && !access) || prompts.length === 0) {
  throw new Error("AGENT_URL, a prompt, and an Access service token or ADMIN_TOKEN are required");
}
const deadline = Date.now() + Number(process.env.TIMEOUT_MS ?? 420_000);

const created = await fetch(`${base}/api/sessions`, {
  method: "POST",
  headers: access ?? { Authorization: `Bearer ${token}` },
  redirect: "manual",
});
if (!created.ok) throw new Error(`create session: ${created.status}`);
const { sessionId } = await created.json();
console.log(`session ${sessionId}`);

// Node's WebSocket takes request headers as a second argument. The admin token rides in the query instead.
const query = access ? "" : `&token=${encodeURIComponent(token)}`;
const socket = new WebSocket(
  `${base.replace(/^http/, "ws")}/api/sessions/${sessionId}?username=verify${query}`,
  access ? { headers: access } : undefined,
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
let sequence = 0;
const command = (body) =>
  new Promise((resolve, reject) => {
    const requestId = `verify-${++sequence}`;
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
const entries = async (conversationId) =>
  (await command({ type: "conversation.entries", conversationId, order: "ascending", limit: 100 }))
    .page.items;
const lines = (items) =>
  items.flatMap((entry) =>
    (entry.model ?? []).map((message) => `${message.role}: ${textOf(message).slice(0, 1500)}`),
  );

const { conversationId } = await command({ type: "conversation.create" });
let printed = 0;
for (const prompt of prompts) {
  await command({ type: "prompt.submit", conversationId, content: prompt });
  // Done when the main agent has answered a subagent's final report, or answered directly without spawning.
  for (;;) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the main agent");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const transcript = lines(await entries(conversationId));
    for (const line of transcript.slice(printed)) console.log(`[main] ${line}`);
    printed = transcript.length;
    const last = transcript.at(-1) ?? "";
    const spawned = transcript.some((line) => line.includes("<call subagent_spawn"));
    const reports = transcript.filter((line) =>
      /^user: \[\w+ \[subagent|^user: \[subagent .*\] (done|failed)/.test(line),
    ).length;
    const spawns = transcript.filter((line) => line.includes("<call subagent_spawn")).length;
    if (
      last.startsWith("assistant: ") &&
      !last.includes("<call ") &&
      (!spawned || reports >= spawns)
    )
      break;
  }
}
for (const child of children) {
  console.log(`\n--- subagent conversation ${child}`);
  for (const line of lines(await entries(child))) console.log(`[sub ${child}] ${line}`);
}
socket.close();
