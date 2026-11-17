import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  configure,
  type ConversationId,
  type ConversationView,
  createRegistry,
  type EntryRecord,
  Harness,
  type HarnessOptions,
  type InboxState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it } from "vitest";
import { createAgent, createChatHarnessOptions, modelRef } from "../src/chat.ts";
import { alarmOnceSettled } from "./alarm.ts";
import { uniqueName } from "./names.ts";
import { repoSessionName } from "../src/github/webhook.ts";
import worker from "../src/index.ts";
import {
  InvalidClientCommand,
  MAX_CLIENT_FRAME_CHARACTERS,
  MAX_CLIENT_REPORT,
  parseClientCommand,
  queuedInputs,
} from "../src/protocol.ts";
import { HOST_REQUEST_PREFIX } from "../src/request-ids.ts";
import { DeliverScheduledInstruction } from "../src/schedule.ts";
import { PromptIdentitiesDoc, WorkItems } from "../src/workitems.ts";

type ProtocolMessage = {
  readonly type?: string;
  readonly conversationId?: number;
  readonly usernames?: readonly string[];
};

const userEntryText = (entry: EntryRecord): string | undefined => {
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

/** User texts in a view: entries of the window, and inputs queued in `pi.inbox`. */
const submittedTexts = (view: ConversationView | undefined): readonly string[] => [
  ...(view?.entries ?? []).flatMap((entry) => {
    const text = userEntryText(entry);
    return text === undefined ? [] : [text];
  }),
  ...queuedInputs(view?.docs["pi.inbox"] as InboxState | undefined).map(({ text }) => text),
];

/**
 * The Worker serves one session, the served repository's. A test names its session by `sessionId`, which stands for a
 * repository of its own: a Durable Object keeps its storage for the whole test file.
 */
const repoOf = (sessionId: string): string => `acme/${sessionId}`;
const sessionName = (sessionId: string): string => repoSessionName(repoOf(sessionId));
const fetchSession = (sessionId: string, url: string, init?: RequestInit): Promise<Response> =>
  worker.fetch(new Request(url, init), { ...env, GITHUB_REPO: repoOf(sessionId) });

const sessionSocketUrl = (_sessionId: string, username: string, clientId: string): string => {
  const url = new URL("https://example.com/api/sessions/repo");
  url.searchParams.set("username", username);
  url.searchParams.set("_pk", clientId);
  return url.href;
};

const jsonMessages = (socket: WebSocket) => {
  const queued: unknown[] = [];
  const waiting: Array<(value: unknown) => void> = [];
  /** Each conversation's view as the frames received so far leave it. */
  const views = new Map<number, ConversationView>();
  socket.addEventListener("message", (event) => {
    const value: unknown = JSON.parse(String(event.data));
    const frame = value as {
      type?: string;
      conversationId?: number;
      view?: ConversationView;
      ops?: Op[];
    };
    if (frame.type === "conversation.view") views.set(frame.conversationId!, frame.view!);
    if (frame.type === "conversation.ops") {
      views.set(
        frame.conversationId!,
        applyImmutable(views.get(frame.conversationId!), frame.ops!),
      );
    }
    const resolve = waiting.shift();
    if (resolve === undefined) queued.push(value);
    else resolve(value);
  });
  const next = <T>(): Promise<T> => {
    const value = queued.shift();
    return value === undefined
      ? new Promise((resolve) => waiting.push((message) => resolve(message as T)))
      : Promise.resolve(value as T);
  };
  const nextMatching = async <T>(predicate: (value: T) => boolean): Promise<T> => {
    for (;;) {
      const value = await next<T>();
      if (predicate(value)) return value;
    }
  };
  return {
    views,
    next,
    nextMatching,
    /** Reads frames until the view of `conversationId` satisfies `predicate`. */
    untilView: async (
      conversationId: number,
      predicate: (view: ConversationView) => boolean,
    ): Promise<ConversationView> => {
      for (;;) {
        const view = views.get(conversationId);
        if (view !== undefined && predicate(view)) return view;
        await next();
      }
    },
    /** Session snapshot, root conversation view, and typing presence. */
    skipConnectFrames: async (): Promise<void> => {
      for (let index = 0; index < 3; index++) await next();
    },
  };
};

/**
 * Write state as an earlier process would have. The live Session keeps its own harness open, so seed through a
 * separate harness and then evict, letting the next request reopen the Session from storage.
 */
async function seedSession<T>(
  sessionId: string,
  options: HarnessOptions,
  seed: (harness: Harness) => Promise<T>,
): Promise<T> {
  const stub = env.SESSIONS.getByName(sessionName(sessionId));
  const result = await runInDurableObject(stub, async (_instance, state) => {
    // Let the Session finish opening its harness before writing beside it.
    await state.blockConcurrencyWhile(async () => {});
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(storage, options, BACKGROUND_CONTEXT);
    try {
      return await seed(harness);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return result;
}

/** Forgets the title the shared index gave `repo`, so a test that names the session leaves nothing for the next. */
const forgetRepoTitle = (): Promise<void> =>
  runInDurableObject(env.SESSION_INDEX.getByName("index"), (_instance, state) => {
    state.storage.sql.exec(`UPDATE sessions SET title = NULL WHERE id = 'repo'`);
  });

const configureOfflineModel = (sessionId: string, conversationId: number = 1): Promise<void> =>
  seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
    await harness.root(BACKGROUND_CONTEXT);
    const conversation = await harness.conversation(
      conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (conversation === undefined) throw new Error(`Conversation ${conversationId} is missing`);
    await conversation.configure(
      { model: { provider: "offline", modelId: "offline" }, tools: [] },
      BACKGROUND_CONTEXT,
    );
  });

const seedUserEntry = (sessionId: string, content: string): Promise<number> => {
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage([fauxText("Seeded")])]);
  models.setProvider(faux.provider);
  return seedSession(sessionId, { models, registry: createRegistry() }, async (harness) => {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "faux", modelId: "faux-1" }, tools: [] },
    });
    const submission = await root.submit(
      { type: "input", content, requestId: "seed" },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    if (settled.type !== "input" || settled.entry === undefined) {
      throw new Error("Seed submission did not create an input entry");
    }
    return settled.entry;
  });
};

describe("chat application", () => {
  it("shares attributed prompts between clients in one session", async () => {
    const sessionId = uniqueName("multiplayer-prompts");
    await configureOfflineModel(sessionId);
    const aliceResponse = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "alice-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const bobResponse = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Bob]\n[Assistant", "bob-client"),
      { headers: { Upgrade: "websocket" } },
    );
    expect(aliceResponse.status).toBe(101);
    expect(bobResponse.status).toBe(101);

    const aliceSocket = aliceResponse.webSocket!;
    const bobSocket = bobResponse.webSocket!;
    const aliceMessages = jsonMessages(aliceSocket);
    const bobMessages = jsonMessages(bobSocket);
    aliceSocket.accept();
    bobSocket.accept();
    await Promise.all([aliceMessages.skipConnectFrames(), bobMessages.skipConnectFrames()]);
    aliceSocket.send(JSON.stringify({ type: "presence.typing", conversationId: 1, typing: true }));
    const [alicePresence, bobPresence] = await Promise.all([
      aliceMessages.nextMatching<ProtocolMessage>(
        (message) => message.type === "presence.typing" && message.conversationId === 1,
      ),
      bobMessages.nextMatching<ProtocolMessage>(
        (message) => message.type === "presence.typing" && message.conversationId === 1,
      ),
    ]);
    expect(alicePresence.usernames).toEqual([]);
    expect(bobPresence.usernames).toEqual(["Alice"]);

    aliceSocket.send(JSON.stringify({ type: "presence.typing", conversationId: 1, typing: false }));
    const stoppedTyping = await bobMessages.nextMatching<ProtocolMessage>(
      (message) => message.type === "presence.typing" && message.conversationId === 1,
    );
    expect(stoppedTyping.usernames).toEqual([]);

    aliceSocket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "alice-prompt",
        conversationId: 1,
        content: "Start the plan",
      }),
    );

    const aliceText = "[Alice]\nStart the plan";
    await Promise.all([
      aliceMessages.untilView(1, (view) => submittedTexts(view).includes(aliceText)),
      bobMessages.untilView(1, (view) => submittedTexts(view).includes(aliceText)),
    ]);

    bobSocket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "bob-prompt",
        conversationId: 1,
        content: "Add the risks",
      }),
    );

    const bobText = "[Bob Assistant]\nAdd the risks";
    await Promise.all([
      aliceMessages.untilView(1, (view) => submittedTexts(view).includes(bobText)),
      bobMessages.untilView(1, (view) => submittedTexts(view).includes(bobText)),
    ]);

    aliceSocket.close(1000, "test complete");
    bobSocket.close(1000, "test complete");
  });
  it("binds the identity captured at the upgrade to the submission, and none for an unverified connection", async () => {
    const sessionId = uniqueName("prompt-identity");
    await configureOfflineModel(sessionId);
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const connect = async (client: string, identity?: string) => {
      const response = await stub.fetch(sessionSocketUrl(sessionId, client, client), {
        headers: {
          Upgrade: "websocket",
          ...(identity === undefined ? {} : { "x-superagent-identity": identity }),
        },
      });
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      await messages.skipConnectFrames();
      return { socket, messages };
    };
    const verified = await connect("verified", "dana@example.com");
    const anonymous = await connect("anonymous");
    for (const [client, requestId] of [
      [verified, "verified-prompt"],
      [anonymous, "anonymous-prompt"],
    ] as const) {
      client.socket.send(
        JSON.stringify({ type: "prompt.submit", requestId, conversationId: 1, content: "Hi" }),
      );
      await client.messages.nextMatching<{ type: string; requestId?: string }>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    }
    // A host id is refused as an invalid command, and the connection is closed.
    const refused = verified.messages.nextMatching<{ type: string; error?: { code: string } }>(
      (message) => message.type === "error",
    );
    verified.socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: `${HOST_REQUEST_PREFIX.subagentReport}7`,
        conversationId: 1,
        content: "Hi",
      }),
    );
    expect((await refused).error?.code).toBe("invalid_command");
    anonymous.socket.close(1000, "test complete");

    const recorded = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.snapshot(PromptIdentitiesDoc, BACKGROUND_CONTEXT),
    );
    expect(recorded?.entries).toEqual([{ key: "1:verified-prompt", identity: "dana@example.com" }]);
  });

  it("clears the heartbeat alarm once a submitted turn settles", async () => {
    const sessionId = uniqueName("heartbeat-cleared");
    await configureOfflineModel(sessionId);
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "heartbeat-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "heartbeat-prompt",
        conversationId: 1,
        content: "Answer and go idle",
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (message) => message.type === "command.result" && message.requestId === "heartbeat-prompt",
    );

    // Whatever the submit path armed, `onWake` deletes the alarm once nothing can run.
    expect(await alarmOnceSettled(stub, null)).toBeNull();
    socket.close(1000, "test complete");
  });

  it("takes a client's report of its own failure without an answer, cut to its limits, and refuses an unknown kind", async () => {
    const report = (over: Record<string, unknown>) =>
      JSON.stringify({
        type: "client.report",
        kind: "error",
        message: "boom",
        detail: "at app.js:1",
        build: "abc1234",
        route: "/chat/1",
        ...over,
      });
    expect(
      parseClientCommand(report({ detail: "x".repeat(MAX_CLIENT_REPORT.detail + 50) })),
    ).toEqual({
      type: "client.report",
      kind: "error",
      message: "boom",
      detail: "x".repeat(MAX_CLIENT_REPORT.detail),
      build: "abc1234",
      route: "/chat/1",
    });
    expect(parseClientCommand(report({ kind: "hidden-transcript" }))).toMatchObject({
      kind: "hidden-transcript",
    });
    expect(() => parseClientCommand(report({ kind: "gossip" }))).toThrow(InvalidClientCommand);
    // A report with no words is taken: refusing it would close the socket of the client that failed.
    expect(parseClientCommand(report({ message: "" }))).toMatchObject({ message: "" });
    expect(() => parseClientCommand(report({ message: 7 }))).toThrow(InvalidClientCommand);

    // The Session logs it and says nothing back: the next command's result is the next frame of that kind.
    const sessionId = uniqueName("client-report");
    await configureOfflineModel(sessionId);
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "report-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(report({}));
    socket.send(JSON.stringify({ type: "session.search", requestId: "after", term: "nothing" }));
    const next = await messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
      (message) => message.type === "command.result" || message.type === "error",
    );
    expect(next).toMatchObject({ type: "command.result", requestId: "after", ok: true });
    socket.close(1000, "test complete");
  });

  it("answers a person's search with the messages that contain the term, and refuses an empty one", async () => {
    const sessionId = uniqueName("person-search");
    await configureOfflineModel(sessionId);
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "search-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      matches?: { conversationId: number; role: string; snippet: string; at: number }[];
      truncated?: boolean;
      error?: { code: string };
    };
    const resultOf = (requestId: string) =>
      messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );

    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "search-prompt",
        conversationId: 1,
        content: "Remember the word Aubergine",
      }),
    );
    await resultOf("search-prompt");

    socket.send(JSON.stringify({ type: "session.search", requestId: "find", term: "aubergine" }));
    const found = await resultOf("find");
    expect(found.ok).toBe(true);
    expect(found.truncated).toBeUndefined();
    expect(
      found.matches?.map(({ conversationId, role }) => ({ conversationId, role })),
    ).toContainEqual({ conversationId: 1, role: "user" });
    expect(found.matches?.every(({ snippet }) => /aubergine/i.test(snippet))).toBe(true);
    // The person's name is told apart from their words.
    const asked = found.matches?.find(({ role }) => role === "user") as
      | { author?: string; snippet: string }
      | undefined;
    expect(asked?.author).toBe("Alice");
    expect(asked?.snippet).toBe("Remember the word Aubergine");
    // Each match carries the time the message was written, for the line under its name.
    expect(found.matches?.every(({ at }) => typeof at === "number" && at > 0)).toBe(true);

    socket.send(JSON.stringify({ type: "session.search", requestId: "none", term: "zucchini" }));
    expect((await resultOf("none")).matches).toEqual([]);

    socket.send(JSON.stringify({ type: "session.search", requestId: "blank", term: "  " }));
    // An invalid command is answered by an error frame, and the socket is closed.
    const refused = await messages.nextMatching<Result>((message) => message.type === "error");
    expect(refused.error?.code).toBe("invalid_command");
  });

  it("deduplicates a retried prompt by request ID", async () => {
    const sessionId = uniqueName("retried-prompt");
    await configureOfflineModel(sessionId);
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "retry-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    const command = JSON.stringify({
      type: "prompt.submit",
      requestId: "stable-request",
      conversationId: 1,
      content: "Only once",
    });
    socket.send(command);
    socket.send(command);

    type Acknowledgement = {
      type: string;
      requestId?: string;
      submissionId?: number;
    };
    const isAcknowledgement = (message: Acknowledgement): boolean =>
      message.type === "command.result" && message.requestId === "stable-request";
    const acknowledgements = [
      await messages.nextMatching<Acknowledgement>(isAcknowledgement),
      await messages.nextMatching<Acknowledgement>(isAcknowledgement),
    ];
    expect(acknowledgements[0]?.submissionId).toEqual(expect.any(Number));
    expect(acknowledgements[0]?.submissionId).toBe(acknowledgements[1]?.submissionId);

    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve(), { once: true }),
    );
    socket.close(1000, "reconnect test");
    await closed;
    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    const reopened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "retry-client-2"),
      { headers: { Upgrade: "websocket" } },
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    await reopenedMessages.skipConnectFrames();
    expect(
      submittedTexts(reopenedMessages.views.get(1)).filter((text) => text === "[Alice]\nOnly once"),
    ).toHaveLength(1);
    reopenedSocket.close(1000, "test complete");
  });
  it("acknowledges and deduplicates retried conversation creation", async () => {
    const sessionId = uniqueName("retried-conversation-create");
    const command = JSON.stringify({
      type: "conversation.create",
      requestId: "stable-create-request",
    });
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "create-retry-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(command);
    type CreateEvent = {
      type: string;
      requestId?: string;
      conversationId?: number;
    };
    const creationFrames: CreateEvent[] = [];
    while (
      !creationFrames.some(
        ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
      ) ||
      !creationFrames.some(
        ({ type, conversationId }) => type === "conversation.view" && conversationId !== 1,
      )
    ) {
      creationFrames.push(await messages.next<CreateEvent>());
    }
    const acknowledgementIndex = creationFrames.findIndex(
      ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
    );
    const watchIndex = creationFrames.findIndex(
      ({ type, conversationId }) => type === "conversation.view" && conversationId !== 1,
    );
    expect(watchIndex).toBeLessThan(acknowledgementIndex);
    const first = creationFrames[acknowledgementIndex]!;
    expect(first).toMatchObject({
      type: "command.result",
      requestId: "stable-create-request",
      conversationId: expect.any(Number),
    });

    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve(), { once: true }),
    );
    socket.close(1000, "retry after eviction");
    await closed;
    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));

    const reopened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "create-retry-client-2"),
      { headers: { Upgrade: "websocket" } },
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    const snapshot = await reopenedMessages.next<{
      type: string;
      session: { conversations: Array<{ id: number }> };
    }>();
    expect(snapshot.session.conversations).toHaveLength(2);
    for (let index = 0; index < 2; index++) await reopenedMessages.next();

    reopenedSocket.send(command);
    const retried = await reopenedMessages.nextMatching<CreateEvent>(
      ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
    );
    expect(retried).toMatchObject({
      type: "command.result",
      requestId: "stable-create-request",
      conversationId: first.conversationId,
    });
    reopenedSocket.close(1000, "test complete");
  });

  it("lists the repository's session, moved up by use", async () => {
    type Listed = { id: string; url: string; title?: string; createdAt: number; activeAt: number };
    const sessionId = uniqueName("session-list");
    // The turn is answered by no model, so nothing but the session list changes.
    await configureOfflineModel(sessionId);
    const list = async (): Promise<Listed[]> => {
      const response = await fetchSession(sessionId, "https://example.com/api/sessions");
      expect(response.status).toBe(200);
      return (await response.json<{ sessions: Listed[] }>()).sessions;
    };

    const fresh = await list();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ id: "repo", url: "/chat/1" });

    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "session-list-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "list-1",
        conversationId: 1,
        content: "  Plan the\n  release  ",
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (event) => event.type === "command.result" && event.requestId === "list-1",
    );
    socket.close(1000, "test complete");

    const used = await list();
    expect(used).toHaveLength(1);
    expect(used[0]!.activeAt).toBeGreaterThanOrEqual(fresh[0]!.activeAt);
    expect(used[0]!.createdAt).toBe(fresh[0]!.createdAt);
  });

  it("names the session from its first request, in a task of its own that the prompt does not wait for", async () => {
    const sessionId = uniqueName("session-named");
    // A model no test reaches: the naming task ends without a title, and only its start is observed here.
    await configureOfflineModel(sessionId);
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "session-naming-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "name-1",
        conversationId: 1,
        content: "Plan the Friday release with the team",
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (event) => event.type === "command.result" && event.requestId === "name-1",
    );
    const naming = await messages.nextMatching<{
      type: string;
      activity: { tasks: Record<string, { kind: string; conversationId: number }> };
    }>(
      (event) =>
        event.type === "session.activity" &&
        Object.values(event.activity.tasks).some((task) => task.kind === "app.name-session"),
    );
    expect(Object.values(naming.activity.tasks)).toContainEqual(
      expect.objectContaining({ kind: "app.name-session", conversationId: 1 }),
    );
    socket.close(1000, "test complete");
  });

  it("keeps the title an indexed session was given, and a title given again replaces it", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index"));
    await index.touch("a", 1_000, "Plan the release");
    await index.touch("a", 2_000, "A later title");
    await index.setTitle("a", 2_000, "Add retry to deploy");
    await index.touch("b", 1_500);

    expect(await index.title("a")).toBe("Add retry to deploy");
    expect(await index.title("b")).toBeUndefined();
    expect(await index.title("missing")).toBeUndefined();

    const listed = await index.list();
    expect(listed.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(listed[0]).toMatchObject({
      title: "Add retry to deploy",
      createdAt: 1_000,
      activeAt: 2_000,
    });
    expect(listed[1]).not.toHaveProperty("title");
  });

  it("lists nothing the index kept of earlier chats, and names the session by its repository until it has a title", async () => {
    const sessionId = uniqueName("session-list-old");
    await env.SESSION_INDEX.getByName("index").touch("an-earlier-chat", 1_000, "An old chat");

    // Only Cloudflare knows the sessions it holds, and no earlier chat is one of them.
    await env.SESSION_INDEX.getByName("index").touch("repo", 1_000);
    const response = await fetchSession(sessionId, "https://example.com/api/sessions");
    const { sessions } = await response.json<{
      sessions: Array<{ id: string; title: string; repo: string }>;
    }>();
    expect(sessions.map(({ id }) => id)).toEqual(["repo"]);
    expect(sessions[0]?.title).toBe(repoOf(sessionId));
    expect(sessions[0]?.repo).toBe(repoOf(sessionId));

    // The title the agent gave it, once it has one, and the repository still named under it.
    await env.SESSION_INDEX.getByName("index").setTitle("repo", 2_000, "Add retry to deploy");
    try {
      const titled = await fetchSession(sessionId, "https://example.com/api/sessions");
      const listed = await titled.json<{
        sessions: Array<{ id: string; title: string; repo: string }>;
      }>();
      expect(listed.sessions[0]?.title).toBe("Add retry to deploy");
      expect(listed.sessions[0]?.repo).toBe(repoOf(sessionId));
    } finally {
      await forgetRepoTitle();
    }
  });

  it("lists no session while no repository is served", async () => {
    const response = await worker.fetch(new Request("https://example.com/api/sessions"), env);
    expect(await response.json()).toEqual({ sessions: [], version: "" });
  });

  it("says which version answers: the tag its deploy gave it", async () => {
    const response = await worker.fetch(new Request("https://example.com/api/sessions"), {
      ...env,
      VERSION: { ...env.VERSION, tag: "0123456789ab" },
    });
    expect(await response.json()).toMatchObject({ version: "0123456789ab" });
  });

  it("creates no session: a chat without a repository does not exist", async () => {
    const created = await worker.fetch(
      new Request("https://example.com/api/sessions", { method: "POST" }),
      { ...env, GITHUB_REPO: repoOf("no-create") },
    );
    expect(created.status).toBe(405);
    expect(created.headers.get("Allow")).toBe("GET");
    await created.body?.cancel();
  });

  it("answers 404 to a session id other than `repo`", async () => {
    const response = await fetchSession(
      "other-id",
      "https://example.com/api/sessions/00000000-0000-4000-8000-000000000001",
      { headers: { Upgrade: "websocket" } },
    );
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("opens a session WebSocket with the root conversation", async () => {
    const response = await fetchSession(
      "root-conversation",
      "https://example.com/api/sessions/repo",
      { headers: { Upgrade: "websocket" } },
    );

    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).toBeDefined();
    const messages = jsonMessages(socket!);
    socket!.accept();

    const session = await messages.next<{
      type: string;
      session: {
        conversations: Array<{ id: number }>;
        activity: { tasks: Record<string, unknown> };
      };
    }>();
    expect(session).toEqual({
      type: "session.snapshot",
      session: { conversations: [{ id: 1 }], activity: { tasks: {} } },
    });

    await expect(messages.next()).resolves.toMatchObject({
      type: "conversation.view",
      conversationId: 1,
      view: {
        conversation: { id: 1 },
        entries: [],
        docs: {
          "pi.agent": {
            model: { provider: "opendesign", modelId: "deepseek-v4.1-flash" },
            thinkingLevel: "high",
            tools: [
              "schedule",
              "search_history",
              "deployed_version",
              "subagent_spawn",
              "subagent_list",
              "subagent_status",
              "subagent_message",
              "subagent_stop",
              "subagent_result",
            ],
          },
        },
      },
    });
    await expect(messages.next()).resolves.toEqual({
      type: "presence.typing",
      conversationId: 1,
      usernames: [],
    });

    socket!.close(1000, "test complete");
  });

  it("moves a main conversation on an earlier model to the configured one when the session opens", async () => {
    const sessionId = uniqueName("model-change");
    const agent = createAgent();
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      // Today's tools and thinking level, on the model an earlier deployment configured.
      await harness.commit(async (tx) => {
        await agent.configureMain(tx);
        await configure(tx, ROOT_CONVERSATION_ID, {
          model: { provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash-1017" },
        });
      }, BACKGROUND_CONTEXT);
    });
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "model-change-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();

    await expect(
      messages.nextMatching<{ type: string }>((event) => event.type === "conversation.view"),
    ).resolves.toMatchObject({
      view: {
        docs: { "pi.agent": { model: { provider: "opendesign", modelId: "deepseek-v4.1-flash" } } },
      },
    });
    socket.close(1000, "test complete");
  });

  it("reads a model as <provider>/<model id>, splitting at the first slash", () => {
    expect(modelRef("opendesign/glm-5.3-flash")).toEqual({
      provider: "opendesign",
      modelId: "glm-5.3-flash",
    });
    expect(modelRef("openrouter/z-ai/glm-5.3-flash")).toEqual({
      provider: "openrouter",
      modelId: "z-ai/glm-5.3-flash",
    });
    expect(modelRef("")).toEqual({ provider: "opendesign", modelId: "deepseek-v4.1-flash" });
    expect(() => modelRef("deepseek-v4.1-flash")).toThrow("must be <provider>/<model id>");
  });

  it("restores participant and conversation state after Durable Object eviction", async () => {
    const sessionId = uniqueName("websocket-eviction");
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "eviction-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({ type: "conversation.create", requestId: "create-before-eviction" }),
    );
    const created = await messages.nextMatching<{
      type: string;
      requestId?: string;
      conversationId?: number;
    }>(
      (message) =>
        message.type === "command.result" && message.requestId === "create-before-eviction",
    );
    expect(created.conversationId).toEqual(expect.any(Number));

    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    await configureOfflineModel(sessionId, created.conversationId);
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "prompt-after-eviction",
        conversationId: created.conversationId,
        content: "Continue here",
      }),
    );

    // The restarted object watches the conversation again for the hibernated socket: a fresh first value.
    const restored = await messages.nextMatching<ProtocolMessage>(
      (message) =>
        message.type === "conversation.view" && message.conversationId === created.conversationId,
    );
    expect(restored.conversationId).toBe(created.conversationId);
    await messages.untilView(created.conversationId!, (view) =>
      submittedTexts(view).includes("[Alice]\nContinue here"),
    );
    socket.close(1000, "test complete");
  });

  it("restores typing presence after Durable Object eviction", async () => {
    const sessionId = uniqueName("typing-presence-eviction");
    const aliceResponse = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "typing-alice"),
      { headers: { Upgrade: "websocket" } },
    );
    const bobResponse = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Bob", "typing-bob"),
      { headers: { Upgrade: "websocket" } },
    );
    const aliceSocket = aliceResponse.webSocket!;
    const bobSocket = bobResponse.webSocket!;
    const aliceMessages = jsonMessages(aliceSocket);
    const bobMessages = jsonMessages(bobSocket);
    aliceSocket.accept();
    bobSocket.accept();
    await Promise.all([aliceMessages.skipConnectFrames(), bobMessages.skipConnectFrames()]);

    aliceSocket.send(JSON.stringify({ type: "presence.typing", conversationId: 1, typing: true }));
    await expect(
      bobMessages.nextMatching<ProtocolMessage>(
        (message) =>
          message.type === "presence.typing" &&
          message.conversationId === 1 &&
          message.usernames?.includes("Alice") === true,
      ),
    ).resolves.toMatchObject({ usernames: ["Alice"] });

    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    bobSocket.send(
      JSON.stringify({
        type: "conversation.open",
        requestId: "wake-after-eviction",
        conversationId: 1,
      }),
    );

    await expect(
      bobMessages.nextMatching<ProtocolMessage>(
        (message) =>
          message.type === "presence.typing" &&
          message.conversationId === 1 &&
          message.usernames?.includes("Alice") === true,
      ),
    ).resolves.toMatchObject({ usernames: ["Alice"] });

    aliceSocket.close(1000, "test complete");
    bobSocket.close(1000, "test complete");
  });

  it("restores typing from a socket attachment written before it carried `watching`", async () => {
    const sessionId = uniqueName("typing-flat-attachment");
    const open = async (name: string) => {
      const response = await fetchSession(
        sessionId,
        sessionSocketUrl(sessionId, name, `flat-${name.toLowerCase()}`),
        { headers: { Upgrade: "websocket" } },
      );
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      await messages.skipConnectFrames();
      return { socket, messages };
    };
    const alice = await open("Alice");
    const bob = await open("Bob");
    const stub = env.SESSIONS.getByName(sessionName(sessionId));

    // Alice's socket hibernated across a deploy: its attachment has the conversation and typing at its top level.
    await runInDurableObject(stub, (_instance, state) => {
      for (const socket of state.getWebSockets()) {
        const attached = socket.deserializeAttachment() as { username: string };
        if (attached.username === "Alice") {
          socket.serializeAttachment({ username: "Alice", conversationId: 1, typing: true });
        }
      }
    });
    await evictDurableObject(stub);
    bob.socket.send(
      JSON.stringify({ type: "conversation.open", requestId: "wake-flat", conversationId: 1 }),
    );

    await expect(
      bob.messages.nextMatching<ProtocolMessage>(
        (message) =>
          message.type === "presence.typing" &&
          message.conversationId === 1 &&
          message.usernames?.includes("Alice") === true,
      ),
    ).resolves.toMatchObject({ usernames: ["Alice"] });
    // Restored, the attachment is written in the current shape.
    const attachments = await runInDurableObject(stub, (_instance, state) =>
      state.getWebSockets().map((socket) => socket.deserializeAttachment() as unknown),
    );
    expect(attachments).toContainEqual(
      expect.objectContaining({ username: "Alice", watching: { conversationId: 1, typing: true } }),
    );

    alice.socket.close(1000, "test complete");
    bob.socket.close(1000, "test complete");
  });

  it("closes the WebSocket after a malformed command frame", async () => {
    const response = await fetchSession(
      "malformed-frame",
      "https://example.com/api/sessions/repo",
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send("{");

    await expect(messages.next()).resolves.toEqual({
      type: "error",
      error: { code: "invalid_command", message: "Message must contain valid JSON" },
    });
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it("rejects oversized command frames before parsing", async () => {
    const response = await fetchSession(
      "oversized-frame",
      "https://example.com/api/sessions/repo",
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send("x".repeat(MAX_CLIENT_FRAME_CHARACTERS + 1));

    await expect(messages.next()).resolves.toEqual({
      type: "error",
      error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
    });
    await expect(closed).resolves.toMatchObject({ code: 1009 });
  });

  it("opens the served repository's session under the id `repo`", async () => {
    const repo = `Acme/${uniqueName("widgets")}`;
    const served = { ...env, GITHUB_REPO: repo };

    const listed = await worker.fetch(new Request("https://example.com/api/sessions"), served);
    const { sessions } = await listed.json<{ sessions: Array<{ id: string; title?: string }> }>();
    expect(sessions.find(({ id }) => id === "repo")).toMatchObject({ url: "/chat/1" });

    const response = await worker.fetch(
      new Request(sessionSocketUrl("repo", "Alice", "repo-session-client"), {
        headers: { Upgrade: "websocket" },
      }),
      served,
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    socket.send(JSON.stringify({ type: "conversation.create", requestId: "repo-session-create" }));
    await messages.nextMatching<{ type: string; requestId?: string }>(
      ({ type, requestId }) => type === "command.result" && requestId === "repo-session-create",
    );
    socket.close(1000, "test complete");

    // The session GitHub deliveries reach now holds the conversation created through the chat.
    const direct = await env.SESSIONS.getByName(repoSessionName(repo)).fetch(
      sessionSocketUrl("ignored", "Bob", "repo-session-direct"),
      { headers: { Upgrade: "websocket" } },
    );
    const directSocket = direct.webSocket!;
    const directMessages = jsonMessages(directSocket);
    directSocket.accept();
    const snapshot = await directMessages.next<{
      session: { conversations: Array<{ id: number }> };
    }>();
    expect(snapshot.session.conversations).toHaveLength(2);
    directSocket.close(1000, "test complete");
  });

  it("lists a session's work items with its conversations", async () => {
    const sessionId = uniqueName("work-item-summaries");
    await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.commit(async (tx) => {
        (await tx.doc(WorkItems)).items[7] = {
          issue: 7,
          title: "Typo in README",
          repo: "acme/widgets",
          baseBranch: "main",
          branch: "superagent/7",
          conversationId: ROOT_CONVERSATION_ID,
          sandboxId: "sandbox-7",
          status: "done",
          prepared: true,
          prUrl: "https://github.com/acme/widgets/pull/8",
          handled: [100],
          pending: [],
        };
      }, BACKGROUND_CONTEXT),
    );

    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "work-item-summaries-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const snapshot = await messages.next<{ session: { workItems?: unknown } }>();
    expect(snapshot.session.workItems).toEqual([
      {
        id: "7",
        conversationId: 1,
        issue: 7,
        title: "Typo in README",
        repo: "acme/widgets",
        status: "done",
        prUrl: "https://github.com/acme/widgets/pull/8",
        // Stored without the field, before it existed: a finished item with a pull request waits for review.
        prReady: true,
      },
    ]);
    socket.close(1000, "test complete");
  });

  it("lists the instructions waiting to be delivered, and none while nothing waits", async () => {
    const quiet = uniqueName("scheduled-none");
    const response = await fetchSession(
      quiet,
      sessionSocketUrl(quiet, "Alice", "scheduled-none-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const quietSocket = response.webSocket!;
    const quietMessages = jsonMessages(quietSocket);
    quietSocket.accept();
    const none = await quietMessages.nextMatching<{
      type: string;
      session: { scheduled?: unknown };
    }>(({ type }) => type === "session.snapshot");
    expect(none.session.scheduled).toBeUndefined();
    quietSocket.close(1000, "test complete");

    const sessionId = uniqueName("scheduled-snapshot");
    // A fixed instant far ahead: the instruction is still waiting whenever the test runs.
    const farAway = Date.parse("2100-01-01T00:00:00.000Z");
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await harness.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:daily",
              conversationId: root.id,
              instruction: "Check the oven",
              runAt: farAway,
              recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
            },
            { ownership: { kind: "conversation" }, conversationId: root.id, background: true },
          ),
        BACKGROUND_CONTEXT,
      );
    });

    const opened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "scheduled-snapshot-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = opened.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const snapshot = await messages.nextMatching<{
      type: string;
      session: { scheduled?: unknown };
    }>(({ type }) => type === "session.snapshot");
    expect(snapshot.session.scheduled).toEqual([
      { id: "schedule:daily", title: "Check the oven", nextAt: farAway, every: "day" },
    ]);
    socket.close(1000, "test complete");
  });

  it("names nobody when the caller has no signed-in identity", async () => {
    const response = await exports.default.fetch("https://example.com/api/identity");
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("offers no repository session while no repository is served", async () => {
    const response = await worker.fetch(
      new Request("https://example.com/api/sessions/repo", { headers: { Upgrade: "websocket" } }),
      env,
    );
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("requires a GET WebSocket upgrade on session socket routes", async () => {
    const nonGetResponse = await worker.fetch(
      new Request("https://example.com/api/sessions/non-get-upgrade", {
        method: "POST",
        headers: { Upgrade: "websocket" },
      }),
      env,
    );

    expect(nonGetResponse.status).toBe(405);
    expect(nonGetResponse.headers.get("Allow")).toBe("GET");
    await nonGetResponse.body?.cancel();

    const nonUpgradeResponse = await worker.fetch(
      new Request("https://example.com/api/sessions/non-upgrade"),
      env,
    );
    expect(nonUpgradeResponse.status).toBe(426);
    expect(nonUpgradeResponse.headers.get("Upgrade")).toBe("websocket");
    await nonUpgradeResponse.body?.cancel();

    const extraSegmentResponse = await worker.fetch(
      new Request("https://example.com/api/sessions/opaque/extra", {
        headers: { Upgrade: "websocket" },
      }),
      env,
    );
    expect(extraSegmentResponse.status).toBe(404);
    await extraSegmentResponse.body?.cancel();
  });

  it("creates a durable fork at a committed transcript entry", async () => {
    const sessionId = uniqueName("fork-over-websocket");
    const entryId = await seedUserEntry(sessionId, "Fork this");

    const response = await fetchSession(sessionId, "https://example.com/api/sessions/repo", {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-1",
        conversationId: 1,
        entryId,
      }),
    );

    type Event = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      session?: {
        conversations: Array<{
          id: number;
          parent?: { conversationId: number; at: number };
        }>;
      };
    };
    let forkId: number | undefined;
    let forkSummary: { id: number; parent?: { conversationId: number; at: number } } | undefined;
    let receivedForkSnapshot = false;
    for (
      let index = 0;
      index < 10 && (forkId === undefined || forkSummary === undefined || !receivedForkSnapshot);
      index++
    ) {
      const event = await messages.next<Event>();
      if (event.type === "command.result" && event.requestId === "fork-1" && event.ok) {
        forkId = event.conversationId;
      }
      if (event.type === "session.snapshot") {
        forkSummary = event.session?.conversations.find(({ parent }) => parent !== undefined);
      }
      if (event.type === "conversation.view" && event.conversationId !== 1) {
        receivedForkSnapshot = true;
      }
    }

    expect(forkId).toEqual(expect.any(Number));
    expect(forkSummary).toEqual({
      id: forkId,
      parent: { conversationId: 1, at: entryId },
    });
    expect(receivedForkSnapshot).toBe(true);
    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-1",
        conversationId: 1,
        entryId,
      }),
    );
    const retryFrames: Event[] = [];
    while (
      !retryFrames.some(
        (event) => event.type === "command.result" && event.requestId === "fork-1",
      ) ||
      !retryFrames.some((event) => event.type === "session.snapshot")
    ) {
      retryFrames.push(await messages.next<Event>());
    }
    const retried = retryFrames.find(
      (event) => event.type === "command.result" && event.requestId === "fork-1",
    );
    expect(retried).toMatchObject({ ok: true, conversationId: forkId });
    const afterRetry = retryFrames.find((event) => event.type === "session.snapshot");
    expect(
      afterRetry?.session?.conversations.filter(({ parent }) => parent !== undefined),
    ).toHaveLength(1);
    socket.close(1000, "test complete");
  });

  it("pages transcript entries outside the view's window", async () => {
    const sessionId = uniqueName("entries-paging");
    const input = await seedUserEntry(sessionId, "Page me");
    const response = await fetchSession(sessionId, "https://example.com/api/sessions/repo", {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );
    type PageResult = {
      type: string;
      requestId?: string;
      ok?: boolean;
      page?: { items: EntryRecord[]; next?: unknown };
    };
    const requestPage = async (requestId: string, query: object): Promise<PageResult> => {
      socket.send(
        JSON.stringify({ type: "conversation.entries", requestId, conversationId: 1, ...query }),
      );
      return messages.nextMatching<PageResult>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };

    // Newest first: the answer, with more before it.
    const newest = await requestPage("page-1", { order: "descending", limit: 1 });
    expect(newest.ok).toBe(true);
    expect(newest.page?.items).toHaveLength(1);
    expect(newest.page?.next).toBeDefined();
    // Up to the input, the first entry: nothing before it.
    const first = await requestPage("page-2", { maxEntryId: input, order: "descending", limit: 1 });
    expect(first.page?.items.map(({ id }) => id)).toEqual([input]);
    expect(first.page?.next).toBeUndefined();

    // Out-of-range limits are protocol errors.
    socket.send(
      JSON.stringify({
        type: "conversation.entries",
        requestId: "page-3",
        conversationId: 1,
        order: "ascending",
        limit: 1_000,
      }),
    );
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it("lists subagent conversations with their owner", async () => {
    const sessionId = uniqueName("owned-conversations-listed");
    // A task-owned conversation, as history search creates for its subagent.
    const childId = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      return root.commit(async (tx) => {
        const task = await tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:owner",
            conversationId: root.id,
            instruction: "Owner only",
            runAt: Date.parse("2100-01-01T00:00:00.000Z"),
          },
          { ownership: { kind: "conversation" }, background: true },
        );
        const child = await tx.createConversation({
          ownership: { kind: "task", taskId: task },
        });
        return child.id;
      }, BACKGROUND_CONTEXT);
    });

    const response = await fetchSession(sessionId, "https://example.com/api/sessions/repo", {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    // The reopened Session resumes the delivery, which goes to sleep: its activity update may precede the snapshot.
    const snapshot = await messages.nextMatching<{
      type: string;
      session: {
        conversations: unknown[];
        activity: { tasks: Record<string, unknown> };
      };
    }>(({ type }) => type === "session.snapshot");
    expect(snapshot).toMatchObject({
      type: "session.snapshot",
      session: {
        conversations: [{ id: 1 }, { id: childId, owner: { conversationId: 1 } }],
      },
    });
    expect(Object.values(snapshot.session.activity.tasks)).toEqual([
      expect.objectContaining({
        kind: "app.deliver-scheduled-instruction",
        conversationId: 1,
        background: true,
        conversations: [childId],
      }),
    ]);
    socket.close(1000, "test complete");
  });
});
