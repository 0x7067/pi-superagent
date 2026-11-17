// Checks which conversations the session holds, over its chat socket, and prints one line per answer.
// Usage: AGENT_URL=https://... ADMIN_TOKEN=... node scripts/conversations-check.mjs <step> ...
//   seed <word> <main word>       On a version that still makes chats (434fa7e or older): writes <main word> in the main
//                                 conversation, starts a chat with conversation.create and writes <word> there, then
//                                 forks the main conversation. Prints `created <id>` and `forked <id>`.
//   check <id> <word> <main word> Lists the session's conversations, asks to open, read and prompt <id>, searches for
//                                 both words, then sends conversation.create and conversation.fork on sockets of their own.
//   watch <id>                    Opens <id> and waits, silent, until the server closes the socket or TIMEOUT_MS ends,
//                                 and prints how it closed (`closed <code> <reason>`) or `still open`.
//   snapshot                      Prints the conversations a new socket is given: the session started.
// ADMIN_TOKEN is the admin token or a device token, sent in the socket's `?token=` as live-chat.mjs does.
const base = process.env.AGENT_URL;
const token = process.env.ADMIN_TOKEN;
const [step, ...args] = process.argv.slice(2);
if (!base || !token || !["seed", "check", "watch", "snapshot"].includes(step)) {
  throw new Error(
    "AGENT_URL, ADMIN_TOKEN and a step (seed, check, watch or snapshot) are required",
  );
}
const deadline = Date.now() + Number(process.env.TIMEOUT_MS ?? 300_000);
const run = crypto.randomUUID();
let sequence = 0;

/** A socket on the repository's session, with its first snapshot and how it closed. */
const connect = () =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `${base.replace(/^http/, "ws")}/api/sessions/repo?username=verify&token=${encodeURIComponent(token)}`,
    );
    const session = {
      socket,
      pending: new Map(),
      events: [],
      closed: undefined,
      snapshot: undefined,
    };
    session.closing = new Promise((done) =>
      socket.addEventListener("close", (event) => {
        session.closed = { code: event.code, reason: event.reason };
        for (const answer of session.pending.values()) answer(undefined);
        done(session.closed);
      }),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      session.events.push(message);
      if (message.type === "command.result") session.pending.get(message.requestId)?.(message);
      if (message.type === "session.snapshot" && session.snapshot === undefined) {
        session.snapshot = message.session;
        resolve(session);
      }
    });
    socket.addEventListener("error", () => reject(new Error("socket failed")), { once: true });
  });

/** Sends a command; resolves with its result, or undefined when the socket closed first. */
const command = (session, body) =>
  new Promise((resolve) => {
    const requestId = `check-${run}-${++sequence}`;
    session.pending.set(requestId, resolve);
    session.socket.send(JSON.stringify({ ...body, requestId }));
  });

const answer = (result) =>
  result === undefined
    ? "no answer, the socket closed"
    : result.ok
      ? "ok"
      : `refused: ${result.error.message}`;

const listed = (snapshot) =>
  snapshot.conversations
    .map(({ id, owner }) =>
      owner === undefined ? `${id}` : `${id} (owner ${owner.conversationId})`,
    )
    .join(", ");

const textOf = (entry) =>
  (entry.model ?? [])
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    )
    .join("\n");

const entries = async (session, conversationId) =>
  command(session, {
    type: "conversation.entries",
    conversationId,
    order: "ascending",
    limit: 100,
  });

/** Writes a prompt and waits for the agent's answer after it. */
const say = async (session, conversationId, content) => {
  const submitted = await command(session, { type: "prompt.submit", conversationId, content });
  if (!submitted?.ok) throw new Error(`prompt in ${conversationId}: ${answer(submitted)}`);
  for (;;) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for an answer in ${conversationId}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const items = (await entries(session, conversationId)).page.items;
    const own = items.findLastIndex((entry) => textOf(entry).includes(content));
    const reply = items.slice(own + 1).find((entry) => entry.model?.[0]?.role === "assistant");
    if (own !== -1 && reply !== undefined) return items[own];
  }
};

/** What the server sends a command on a socket of its own: an answer, or an error and a close. */
const alone = async (body) => {
  const session = await connect();
  const result = await Promise.race([
    command(session, body),
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);
  if (result !== undefined) {
    session.socket.close();
    return result.ok
      ? `ok, conversationId ${result.conversationId}`
      : `refused: ${result.error.message}`;
  }
  const closed = session.closed ?? (await session.closing);
  const error = session.events.find((event) => event.type === "error")?.error;
  return `error ${error?.code} "${error?.message}", closed ${closed.code}`;
};

if (step === "seed") {
  const [word, mainWord] = args;
  if (!word || !mainWord) throw new Error("seed needs <word> <main word>");
  const session = await connect();
  const main = await say(session, 1, `Reply with the single word ok. Codeword ${mainWord}.`);
  console.log(`main entry ${main.id} holds ${mainWord}`);
  const created = await command(session, { type: "conversation.create" });
  if (!created?.ok) throw new Error(`conversation.create: ${answer(created)}`);
  await say(session, created.conversationId, `Reply with the single word ok. Codeword ${word}.`);
  console.log(`created ${created.conversationId} holds ${word}`);
  const forked = await command(session, {
    type: "conversation.fork",
    conversationId: 1,
    entryId: main.id,
  });
  if (!forked?.ok) throw new Error(`conversation.fork: ${answer(forked)}`);
  console.log(`forked ${forked.conversationId} from entry ${main.id}`);
  session.socket.close();
} else if (step === "check") {
  const [id, word, mainWord] = [Number(args[0]), args[1], args[2]];
  if (!id || !word || !mainWord) throw new Error("check needs <id> <word> <main word>");
  const session = await connect();
  console.log(`snapshot conversations: ${listed(session.snapshot)}`);
  console.log(
    `snapshot lists ${id}: ${session.snapshot.conversations.some((c) => c.id === id) ? "yes" : "no"}`,
  );
  const read = await entries(session, id);
  const stored = read?.ok && read.page.items.some((entry) => textOf(entry).includes(word));
  console.log(
    `conversation.entries ${id}: ${answer(read)}${read?.ok ? `, ${read.page.items.length} entries, ${word} ${stored ? "returned" : "not returned"}` : ""}`,
  );
  console.log(
    `conversation.open ${id}: ${answer(await command(session, { type: "conversation.open", conversationId: id }))}`,
  );
  const prompted = await command(session, {
    type: "prompt.submit",
    conversationId: id,
    content: "Reply with the single word ok.",
  });
  console.log(`prompt.submit ${id}: ${answer(prompted)}`);
  for (const term of [word, mainWord]) {
    const found = await command(session, { type: "session.search", term });
    const where = found?.ok ? [...new Set(found.matches.map((m) => m.conversationId))] : [];
    console.log(
      `session.search ${term}: ${found?.ok ? `${found.matches.length} matches${where.length > 0 ? ` in conversation ${where.join(", ")}` : ""}` : answer(found)}`,
    );
  }
  const newest = (
    await command(session, {
      type: "conversation.entries",
      conversationId: 1,
      order: "descending",
      limit: 1,
    })
  )?.page?.items[0]?.id;
  session.socket.close();
  console.log(`conversation.create: ${await alone({ type: "conversation.create" })}`);
  console.log(
    `conversation.fork: ${await alone({ type: "conversation.fork", conversationId: 1, entryId: newest ?? 1 })}`,
  );
} else if (step === "watch") {
  const id = Number(args[0]);
  if (!id) throw new Error("watch needs <id>");
  const session = await connect();
  console.log(
    `conversation.open ${id}: ${answer(await command(session, { type: "conversation.open", conversationId: id }))}`,
  );
  console.log(`watching ${id}`);
  let timer;
  const closed = await Promise.race([
    session.closing,
    new Promise((resolve) => (timer = setTimeout(resolve, deadline - Date.now()))),
  ]);
  // A close that came first leaves the timer behind; it would keep the process alive until TIMEOUT_MS.
  clearTimeout(timer);
  console.log(
    closed === undefined
      ? `still open when TIMEOUT_MS ended`
      : `closed ${closed.code} ${closed.reason}`,
  );
  session.socket.close();
} else {
  const session = await connect();
  console.log(`snapshot conversations: ${listed(session.snapshot)}`);
  session.socket.close();
}
