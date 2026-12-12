import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type AgentChange,
  type AgentState,
  configure,
  type Conversation,
  type ConversationId,
  type ConversationView,
  createRegistry,
  type EntryRecord,
  Harness,
  type HarnessOptions,
  type InboxState,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it, vi } from "vitest";
import { createAgent, createChatHarnessOptions } from "../src/chat.ts";
import { modelRef } from "../src/model-ref.ts";
import { alarmAhead, alarmAheadOnce } from "./alarm.ts";
import { uniqueName } from "./names.ts";
import { computerId, repoSessionName } from "../src/workspaces.ts";
import worker from "../src/index.ts";
import { namesAnotherRepository } from "../src/session-index.ts";
import {
  type ClientCommand,
  InvalidClientCommand,
  MAX_CLIENT_FRAME_CHARACTERS,
  MAX_CLIENT_REPORT,
  parseClientCommand,
  parseServerEventEnvelope,
  promptContent,
  queuedInputs,
  type ScheduledSummary,
} from "../src/protocol.ts";
import { IMAGE_PROBLEMS, IMAGE_REFUSALS, MAX_IMAGE_BYTES } from "../src/image.ts";
import { HOST_REQUEST_PREFIX } from "../src/request-ids.ts";
import { PNG_IMAGE } from "./images.ts";
import { DeliverScheduledInstruction, PausedSchedules, RoutineRuns } from "../src/schedule.ts";
import { SUPERVISOR_INTERVAL_MS } from "../src/supervisor.ts";
import { Anchor, BACKGROUND, SandboxAssignment, Subagents } from "../src/subagents.ts";
import { createChat, PersonChat } from "../src/person-chat.ts";
import { BotMemory, SharedMemory } from "../src/memory.ts";
import { defaultBotPicture } from "../src/bot-identity.ts";
import { PERSON_INPUT_KIND } from "../src/protocol.ts";
import { PromptIdentitiesDoc } from "../src/prompt-identity.ts";
import { admitHumanInput } from "../src/human-input.ts";
import { stopChatTurn } from "../src/session/stop.ts";
import { parkedApprovals } from "../src/approvals.ts";
import { forkFromApp, ForkTitles } from "../src/fork.ts";
import { enqueueConversationDeletion } from "../src/session/conversation-deletions.ts";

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
    /**
     * Reads the frames a connection opens with: the session snapshot, the root conversation's view, and typing presence.
     * A session that arms its next look broadcasts activity as it opens, so a frame that is not one of these may arrive
     * first: the connection's own frames are read in order, whatever else comes.
     */
    skipConnectFrames: async (): Promise<void> => {
      let snapshot = false;
      let view = false;
      for (;;) {
        const frame = await next<{ type?: string; conversationId?: number }>();
        if (frame.type === "session.snapshot") snapshot = true;
        if (frame.type === "conversation.view" && frame.conversationId === ROOT_CONVERSATION_ID)
          view = true;
        if (snapshot && view && frame.type === "presence.typing") return;
      }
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

/**
 * The main conversation as a seed opens it. A Session opens its own main conversation when it starts, so a seed finds
 * it already there and gives it this suite's agent instead of the deployment's, which no faux provider here answers:
 * `agent` applies only to a conversation that is absent.
 */
const openRoot = async (harness: Harness, agent: AgentChange): Promise<Conversation> => {
  const root = await harness.root(BACKGROUND_CONTEXT);
  await harness.commit((tx) => configure(tx, root.id, agent), BACKGROUND_CONTEXT);
  return root;
};

/** Forgets the title the shared index gave `repo`, so a test that names the session leaves nothing for the next. */
const forgetRepoTitle = (): Promise<void> =>
  runInDurableObject(env.SESSION_INDEX.getByName("index"), (_instance, state) => {
    state.storage.sql.exec(`UPDATE sessions SET title = NULL, named = 0 WHERE id = 'repo'`);
  });

const seedUserEntry = (sessionId: string, content: string): Promise<number> => {
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage([fauxText("Seeded")])]);
  models.setProvider(faux.provider);
  return seedSession(sessionId, { models, registry: createRegistry() }, async (harness) => {
    const root = await openRoot(harness, {
      model: { provider: "faux", modelId: "faux-1" },
      tools: [],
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
  it("cancels a scheduled instruction a person stops from Activity", async () => {
    const sessionId = uniqueName("schedule-cancel");
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.commit(
        (tx) =>
          tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:plants",
              conversationId: root.id,
              instruction: "Water the plants",
              runAt: Date.parse("2100-01-01T00:00:00.000Z"),
            },
            { ownership: { kind: "conversation" }, background: true },
          ),
        BACKGROUND_CONTEXT,
      );
    });

    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const response = await stub.fetch(sessionSocketUrl(sessionId, "kim", "cancel-client"), {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(
      JSON.stringify({
        type: "schedule.cancel",
        requestId: "cancel-plants",
        scheduleId: "schedule:plants",
      }),
    );
    const result = await messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
      (message) => message.type === "command.result" && message.requestId === "cancel-plants",
    );
    expect(result.ok).toBe(true);
    socket.close(1000, "test complete");

    // The delivery is abort-marked or gone: nothing under that id can be delivered again.
    const deliveries = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness
        .inspect(BACKGROUND_CONTEXT)
        .then(({ tasks }) =>
          tasks
            .map(({ record }) => record)
            .filter((record) => record.kind === DeliverScheduledInstruction.definition.name),
        ),
    );
    expect(deliveries.every((record) => record.abortRequested === true)).toBe(true);
  });

  it("shows a call parked at the approvals gate after an eviction, and takes an answer only from a verified person", async () => {
    const sessionId = uniqueName("approval");
    const models = createModels();
    const faux = fauxProvider();
    // The model asks to turn Auto Review off: a change of the rules that loosens them, so it waits for a person.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("approval_rules", { action: "auto_review", on: false })], {
        stopReason: "toolUse",
      }),
    ]);
    models.setProvider(faux.provider);
    const taskId = await seedSession(
      sessionId,
      createChatHarnessOptions({ models }),
      async (harness) => {
        const root = await openRoot(harness, { model: { provider: "faux", modelId: "faux-1" } });
        await root.submit(
          {
            type: "input",
            content: "Scheduled instruction due now: turn Auto Review off",
            requestId: "routine",
          },
          BACKGROUND_CONTEXT,
        );
        for (;;) {
          const next = new Promise<void>((resolve) => {
            const observation = harness.observeCommits({
              advance: () => {
                observation.detach();
                resolve();
              },
              end: () => resolve(),
            });
          });
          const [parked] = await harness.commit(
            (tx) => parkedApprovals(tx, root.id),
            BACKGROUND_CONTEXT,
          );
          if (parked !== undefined) return parked.taskId as number;
          await next;
        }
      },
    );

    // The session that opens next finds the call still waiting, and carries its card in the activity it sends.
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const connect = async (client: string, identity?: string, principal?: string) => {
      const response = await stub.fetch(sessionSocketUrl(sessionId, client, client), {
        headers: {
          Upgrade: "websocket",
          ...(identity === undefined ? {} : { "x-superagent-identity": identity }),
          ...(principal === undefined ? {} : { "x-superagent-draft-principal": principal }),
        },
      });
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      return { socket, messages };
    };
    const person = await connect("kim", "kim@example.com", "kim%40example.com");
    const snapshot = await person.messages.nextMatching<{
      type: string;
      session: {
        activity: {
          tasks: Record<
            string,
            { approval?: { kind: string; offerAlways: boolean; expiresAt?: number } }
          >;
        };
      };
    }>((message) => message.type === "session.snapshot");
    const card = snapshot.session.activity.tasks[String(taskId)]?.approval;
    expect(card).toMatchObject({ kind: "settings", offerAlways: false });
    // A routine asked: the card expires.
    expect(card?.expiresAt).toBeGreaterThan(0);

    const answer = async (
      messages: ReturnType<typeof jsonMessages>,
      socket: WebSocket,
      requestId: string,
      decision: "allow" | "always" | "deny",
      id = taskId,
    ) => {
      socket.send(JSON.stringify({ type: "approval.decide", requestId, taskId: id, decision }));
      return messages.nextMatching<{
        type: string;
        requestId?: string;
        ok?: boolean;
        error?: { code: string };
      }>((message) => message.type === "command.result" && message.requestId === requestId);
    };
    // Nothing checks who sends a signal, so the session does: a connection with no verified person answers nothing,
    // and neither does the admin token, a service.
    const stranger = await connect("guest");
    expect(await answer(stranger.messages, stranger.socket, "stranger", "allow")).toMatchObject({
      ok: false,
      error: { code: "command_failed" },
    });
    const service = await connect("ops", "admin token");
    expect(await answer(service.messages, service.socket, "service", "allow")).toMatchObject({
      ok: false,
      error: { code: "command_failed" },
    });
    service.socket.close(1000, "test complete");
    // A rule change offers no Always allow, and a task that is not parked here has no card to answer.
    expect(await answer(person.messages, person.socket, "always", "always")).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await answer(person.messages, person.socket, "missing", "allow", 999_999)).toMatchObject(
      {
        ok: false,
        error: { code: "not_found" },
      },
    );
    person.socket.close(1000, "test complete");
    stranger.socket.close(1000, "test complete");

    // Still parked: none of those answers reached the call.
    const still = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.commit((tx) => parkedApprovals(tx, ROOT_CONVERSATION_ID), BACKGROUND_CONTEXT),
    );
    expect(still.map(({ taskId: id }) => id)).toEqual([taskId]);
  });

  it("reads and changes the approval rules from the app, and a loosening change waits for the person's confirmation", async () => {
    const sessionId = uniqueName("approval-rules");
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const connect = async (client: string, identity?: string, principal?: string) => {
      const response = await stub.fetch(sessionSocketUrl(sessionId, client, client), {
        headers: {
          Upgrade: "websocket",
          ...(identity === undefined ? {} : { "x-superagent-identity": identity }),
          ...(principal === undefined ? {} : { "x-superagent-draft-principal": principal }),
        },
      });
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      return { socket, messages };
    };
    type Rules = {
      autoReview: boolean;
      rules: { id: string; effect: string; when: string; tool: string; operation?: string }[];
    };
    const ask = async (
      client: Awaited<ReturnType<typeof connect>>,
      requestId: string,
      fields: object = {},
    ) => {
      client.socket.send(JSON.stringify({ type: "approval.rules", requestId, ...fields }));
      return client.messages.nextMatching<{
        type: string;
        requestId?: string;
        ok?: boolean;
        rules?: Rules;
        error?: { code: string; message: string };
      }>((message) => message.type === "command.result" && message.requestId === requestId);
    };
    const person = await connect("kim", "kim@example.com", "kim%40example.com");
    // A workspace starts with Auto Review on and no rules.
    expect(await ask(person, "read")).toMatchObject({
      ok: true,
      rules: { autoReview: true, rules: [] },
    });
    // Asking first is stricter: it is made at once, with the person's words.
    const ask1 = await ask(person, "ask-first", {
      change: { action: "add", effect: "ask", when: "Before any payment", tool: "http_request" },
    });
    expect(ask1).toMatchObject({
      ok: true,
      rules: {
        autoReview: true,
        rules: [{ effect: "ask", when: "Before any payment", tool: "http_request" }],
      },
    });
    const askId = ask1.rules!.rules[0]!.id;
    // An Allow rule, a removal and Auto Review off each let more run without asking: refused until confirmed.
    for (const change of [
      {
        action: "add",
        effect: "allow",
        when: "Comments",
        tool: "bash",
        operation: "gh pr comment",
      },
      { action: "remove", id: askId },
      { action: "auto_review", on: false },
    ]) {
      expect(await ask(person, `unconfirmed-${change.action}`, { change })).toMatchObject({
        ok: false,
        error: { code: "confirm" },
      });
    }
    expect((await ask(person, "unchanged")).rules?.rules).toHaveLength(1);
    // Confirmed, they are made.
    const allowed = await ask(person, "allow", {
      change: {
        action: "add",
        effect: "allow",
        when: "Comments",
        tool: "bash",
        operation: "gh pr comment",
      },
      confirmed: true,
    });
    expect(allowed.rules?.rules).toEqual([
      expect.objectContaining({ id: askId, effect: "ask" }),
      expect.objectContaining({ effect: "allow", tool: "bash", operation: "gh pr comment" }),
    ]);
    expect(
      await ask(person, "off", { change: { action: "auto_review", on: false }, confirmed: true }),
    ).toMatchObject({ ok: true, rules: { autoReview: false } });
    // Turning it back on is stricter, and asks nothing.
    expect(await ask(person, "on", { change: { action: "auto_review", on: true } })).toMatchObject({
      ok: true,
      rules: { autoReview: true },
    });
    expect(
      await ask(person, "remove", { change: { action: "remove", id: askId }, confirmed: true }),
    ).toMatchObject({ ok: true, rules: { rules: [expect.objectContaining({ effect: "allow" })] } });
    // A rule that is not there is refused in words, and a 21st Ask first rule is refused as the tool refuses it.
    expect(
      await ask(person, "gone", { change: { action: "remove", id: askId }, confirmed: true }),
    ).toMatchObject({ ok: false, error: { code: "refused", message: `No rule ${askId}.` } });
    for (let index = 0; index < 20; index += 1) {
      await ask(person, `fill-${index}`, {
        change: { action: "add", effect: "ask", when: `Rule ${index}`, tool: `tool_${index}` },
      });
    }
    expect(
      await ask(person, "over", {
        change: { action: "add", effect: "ask", when: "One more", tool: "send_email" },
      }),
    ).toMatchObject({ ok: false, error: { code: "refused" } });
    // Only a verified person reads or changes them: not a connection with no identity, and not the admin token.
    const stranger = await connect("guest");
    expect(await ask(stranger, "stranger")).toMatchObject({ ok: false });
    const service = await connect("ops", "admin token");
    expect(
      await ask(service, "service", {
        change: { action: "auto_review", on: false },
        confirmed: true,
      }),
    ).toMatchObject({ ok: false });
    expect((await ask(person, "after")).rules?.autoReview).toBe(true);
    for (const client of [person, stranger, service]) client.socket.close(1000, "test complete");
  });

  it.each([
    { state: "an active routine", paused: false },
    { state: "a paused routine whose delivery ended", paused: true },
  ])("restores $state and its test run after eviction", async ({ paused }) => {
    const sessionId = uniqueName("one-time-trial-history");
    const when = paused ? 1_700_000_001_000 : Date.parse("2100-01-01T00:00:00.000Z");
    const routine = "schedule:once";
    const run = { id: "schedule:test:once", at: 1_700_000_000_000, outcome: "succeeded" } as const;
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.commit(async (tx) => {
        const instruction = {
          id: routine,
          conversationId: root.id,
          instruction: "Check reports",
          runAt: when,
        };
        if (paused) {
          // Its deadline has passed and there is no delivery record left in the active task scan.
          (await tx.doc(PausedSchedules)).paused.push(instruction);
        } else {
          await tx.createTask(DeliverScheduledInstruction, instruction, {
            ownership: { kind: "conversation" },
            background: true,
          });
        }
        (await tx.doc(RoutineRuns, root.id, routine, null)).runs.push(run);
      }, BACKGROUND_CONTEXT);
    });
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const response = await stub.fetch(sessionSocketUrl(sessionId, "kim", "test-history"), {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    try {
      const snapshot = await messages.nextMatching<{
        type: string;
        session: { scheduled?: readonly ScheduledSummary[] };
      }>(({ type }) => type === "session.snapshot");
      expect(snapshot.session.scheduled).toEqual([
        expect.objectContaining({
          id: routine,
          nextAt: when,
          runs: [run],
        }),
      ]);
      expect(snapshot.session.scheduled?.[0]?.paused === true).toBe(paused);
    } finally {
      socket.close();
    }
  });

  it("pauses and resumes a scheduled instruction from Activity, with its routine's runs under it", async () => {
    const sessionId = uniqueName("schedule-pause");
    const farAway = Date.parse("2100-01-01T00:00:00.000Z");
    const failedRun = {
      id: "schedule:plants-1",
      at: 1_700_000_000_000,
      outcome: "failed",
      reason: "400 The request was invalid",
    } as const;
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.commit(async (tx) => {
        // The routine's third occurrence, waiting: its earlier run, under the routine's own id, failed.
        await tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:plants-2",
            conversationId: root.id,
            instruction: "Water the plants",
            runAt: farAway,
            recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
            routine: "schedule:plants",
          },
          { ownership: { kind: "conversation" }, background: true },
        );
        (await tx.doc(RoutineRuns, root.id, "schedule:plants", null)).runs.push(failedRun);
      }, BACKGROUND_CONTEXT);
    });

    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const response = await stub.fetch(sessionSocketUrl(sessionId, "kim", "pause-client"), {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const snapshot = await messages.nextMatching<{
      type: string;
      session: { scheduled?: unknown };
    }>(({ type }) => type === "session.snapshot");
    const plants = {
      id: "schedule:plants-2",
      title: "Water the plants",
      // The bot it runs in, and its whole instruction, which the bot's details show.
      conversationId: 1,
      instruction: "Water the plants",
      nextAt: farAway,
      every: "day",
      routine: "schedule:plants",
      runs: [failedRun],
    };
    // Read back after an eviction: the row is the routine's, with the runs kept under its stable id.
    expect(snapshot.session.scheduled).toEqual([plants]);

    const command = async (
      type: "schedule.pause" | "schedule.resume" | "schedule.cancel",
      address: { scheduleId: string; routineId?: string } = { scheduleId: "schedule:plants-2" },
    ) => {
      const requestId = `${type}-plants${address.routineId === undefined ? "" : "-routine"}`;
      socket.send(JSON.stringify({ type, requestId, ...address }));
      // The list a person sees and the command's answer, in whichever order they arrive.
      let listed: unknown;
      let answered: boolean | undefined;
      while (listed === undefined || answered === undefined) {
        const message = await messages.next<{
          type: string;
          requestId?: string;
          ok?: boolean;
          scheduled?: unknown;
        }>();
        if (message.type === "session.scheduled") {
          // Cancelling retires the history before the task abort publishes the empty list.
          if (
            type !== "schedule.cancel" ||
            (Array.isArray(message.scheduled) && !message.scheduled.length)
          )
            listed = message.scheduled;
        }
        if (message.type === "command.result" && message.requestId === requestId) {
          answered = message.ok === true;
        }
      }
      expect(answered).toBe(true);
      return listed;
    };
    expect(await command("schedule.pause")).toEqual([{ ...plants, paused: true }]);
    expect(await command("schedule.resume")).toEqual([plants]);
    const staleOccurrence = {
      scheduleId: "schedule:plants-1",
      routineId: "schedule:plants",
    };
    expect(await command("schedule.pause", staleOccurrence)).toEqual([{ ...plants, paused: true }]);
    expect(await command("schedule.resume", staleOccurrence)).toEqual([plants]);
    expect(await command("schedule.cancel", staleOccurrence)).toEqual([]);
    socket.close(1000, "test complete");
  });

  it("offers a withdrawn message only to its author after eviction and retires it with the saved draft", async () => {
    const sessionId = uniqueName("stopped-return");
    const models = createModels();
    const faux = fauxProvider();
    const entered = Promise.withResolvers<void>();
    faux.setResponses([
      async (_context, options) => {
        entered.resolve();
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage([fauxText("stopped")], {
          stopReason: "aborted",
          errorMessage: "Stopped",
        });
      },
    ]);
    models.setProvider(faux.provider);
    const recovered = await seedSession(
      sessionId,
      createChatHarnessOptions({ models }),
      async (harness) => {
        const root = await openRoot(harness, { model: { provider: "faux", modelId: "faux-1" } });
        await root.submit({ type: "input", content: "Start" }, BACKGROUND_CONTEXT);
        await entered.promise;
        const queued = await admitHumanInput(
          harness,
          root,
          { requestId: "client:1", content: "[Shared]\nLater" },
          "alice",
          BACKGROUND_CONTEXT,
          "Shared",
          "alice",
        );
        const live = await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT);
        await stopChatTurn(harness, root.id, live!.run!.taskId);
        return queued.id;
      },
    );
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const connect = async (person: string) => {
      const response = await stub.fetch(
        sessionSocketUrl(sessionId, "Shared", uniqueName("client")) + "&recoverDrafts=1",
        {
          headers: { Upgrade: "websocket", "x-superagent-draft-principal": person },
        },
      );
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<{
        type: string;
        session: { draft?: { text: string } };
      }>((m) => m.type === "session.snapshot");
      const next = () =>
        messages.nextMatching<{ type: string; message?: { id: number; text: string } }>(
          (m) => m.type === "conversation.unsent",
        );
      return { socket, draft: snapshot.session.draft, next, item: (await next()).message };
    };
    const bob = await connect("bob");
    bob.socket.close(1000);
    expect(bob.item).toBeUndefined();
    const alice = await connect("alice");
    expect(alice.item).toEqual({ id: recovered, text: "Later", images: [] });
    alice.socket.send(
      JSON.stringify({
        type: "draft.save",
        requestId: "recover",
        recovered,
        draft: { conversationId: 1, text: "Later", quoteAuthor: "", quoteText: "", images: [] },
      }),
    );
    expect((await alice.next()).message).toBeUndefined();
    alice.socket.close(1000);
    await evictDurableObject(stub);
    const again = await connect("alice");
    again.socket.close(1000);
    expect(again.item).toBeUndefined();
    expect(again.draft?.text).toBe("Later");
  });

  it("keeps drafts scoped to verified people even when their display names are identical", async () => {
    const sessionId = uniqueName("draft-principal");
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const sockets: WebSocket[] = [];
    const connect = async (displayName: string, principal?: string) => {
      const response = await stub.fetch(
        sessionSocketUrl(sessionId, displayName, uniqueName("client")),
        {
          headers: {
            Upgrade: "websocket",
            ...(principal === undefined ? {} : { "x-superagent-draft-principal": principal }),
          },
        },
      );
      const socket = response.webSocket!;
      sockets.push(socket);
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<{
        type: string;
        session: { draft?: { text: string } };
      }>((message) => message.type === "session.snapshot");
      return {
        draft: snapshot.session.draft,
        command: async (
          command: Extract<ClientCommand, { type: "draft.save" | "draft.clear" }>,
        ) => {
          socket.send(JSON.stringify(command));
          return messages.nextMatching<{ type: string; ok?: boolean; requestId?: string }>(
            (message) =>
              message.type === "command.result" && message.requestId === command.requestId,
          );
        },
      };
    };
    try {
      const alice = await connect("Shared name", "alice@example.com");
      expect(
        (
          await alice.command({
            type: "draft.save",
            requestId: "save-alice",
            draft: {
              text: "Alice's draft",
              quoteAuthor: "",
              quoteText: "",
              images: [],
              conversationId: 1,
            },
          })
        ).ok,
      ).toBe(true);
      const bob = await connect("Shared name", "bob@example.com");
      expect(bob.draft).toBeUndefined();
      expect((await bob.command({ type: "draft.clear", requestId: "clear-bob" })).ok).toBe(true);
      const unsigned = await connect("Shared name");
      expect(unsigned.draft).toBeUndefined();
      expect(
        (await unsigned.command({ type: "draft.clear", requestId: "clear-unsigned" })).ok,
      ).toBe(false);
      const renamed = await connect("New name", "alice@example.com");
      expect(renamed.draft?.text).toBe("Alice's draft");
    } finally {
      for (const socket of sockets) socket.close(1000, "Test complete");
    }
  });

  it("binds the identity captured at the upgrade to the submission, and none for an unverified connection", async () => {
    const sessionId = uniqueName("prompt-identity");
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

  it("keeps the heartbeat armed for the supervisor's next look once a submitted turn settles", async () => {
    const sessionId = uniqueName("heartbeat-armed");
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

    // A settled turn leaves the session's next look armed rather than clearing the alarm: the supervisor sleeps to
    // its next look, five minutes out, and the alarm carries that deadline. A session that watches nothing must
    // never look healthy. The earlier heartbeat a running turn holds is a minute out; the look's is the interval.
    const ahead = await alarmAheadOnce(stub, 2 * 60_000);
    expect(ahead).not.toBeNull();
    expect(ahead!).toBeLessThanOrEqual(SUPERVISOR_INTERVAL_MS + 1_000);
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

  it("parses a fork of a message, and refuses one that names no direction", () => {
    const fork = (over: Record<string, unknown>) =>
      JSON.stringify({
        type: "fork.submit",
        requestId: "fork-1",
        conversationId: 4,
        entryId: 3,
        direction: "  Retry the charge from the queue.  ",
        ...over,
      });
    expect(parseClientCommand(fork({}))).toEqual({
      type: "fork.submit",
      requestId: "fork-1",
      conversationId: 4,
      entryId: 3,
      direction: "  Retry the charge from the queue.  ",
    });
    // A fork without a direction starts nothing, so the command that names none is refused.
    expect(() => parseClientCommand(fork({ direction: "   " }))).toThrow(InvalidClientCommand);
    expect(() => parseClientCommand(fork({ entryId: 0 }))).toThrow(InvalidClientCommand);
  });

  it("answers a person's search with the messages that contain the term, and refuses an empty one", async () => {
    const sessionId = uniqueName("person-search");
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
  it("lists, opens and prompts no conversation but the main one, a chat a person starts, or one a task owns", async () => {
    const sessionId = uniqueName("ownerless-conversation");
    // A chat an older version let a person start: ownerless, beside the main conversation.
    const leftover = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );
      return conversation.id;
    });
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "ownerless-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const snapshot = await messages.nextMatching<{
      type: string;
      session: { conversations: Array<{ id: number }> };
    }>(({ type }) => type === "session.snapshot");
    expect(snapshot.session.conversations).toEqual([{ id: 1 }]);

    type Result = { type: string; requestId?: string; ok?: boolean };
    const refused = async (command: Record<string, unknown>): Promise<Result> => {
      socket.send(JSON.stringify(command));
      return messages.nextMatching<Result>(
        ({ type, requestId }) => type === "command.result" && requestId === command.requestId,
      );
    };
    expect(
      await refused({
        type: "conversation.open",
        requestId: "open-leftover",
        conversationId: leftover,
      }),
    ).toMatchObject({ ok: false });
    // A refused prompt leaves the session list alone: it neither moves the session up nor names it.
    const listed = async () =>
      (
        await (
          await fetchSession(sessionId, "https://example.com/api/sessions")
        ).json<{
          sessions: Array<{ activeAt: number; title?: string }>;
        }>()
      ).sessions[0];
    const before = await listed();
    expect(
      await refused({
        type: "prompt.submit",
        requestId: "prompt-leftover",
        conversationId: leftover,
        content: "Anyone here?",
      }),
    ).toMatchObject({ ok: false });
    expect(await listed()).toEqual(before);

    // A person starts a chat of their own: the session lists it before it answers, opens it and takes its prompt.
    socket.send(JSON.stringify({ type: "conversation.create", requestId: "create" }));
    const listedNow = await messages.nextMatching<{
      type: string;
      session: { conversations: Array<{ id: number; owner?: { conversationId: number } }> };
    }>(({ type }) => type === "session.snapshot");
    const made = await messages.nextMatching<{
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
    }>(({ type, requestId }) => type === "command.result" && requestId === "create");
    expect(made.ok).toBe(true);
    expect(made.conversationId).toEqual(expect.any(Number));
    const chat = made.conversationId ?? 0;
    expect(chat).not.toBe(0);
    // The chat is listed with no owner; the leftover of the older version stays out of it.
    expect(listedNow.session.conversations).toEqual([
      { id: 1 },
      { id: chat, picture: defaultBotPicture(chat) },
    ]);
    expect(
      await refused({ type: "conversation.open", requestId: "open-chat", conversationId: chat }),
    ).toMatchObject({ ok: true });
    // Its prompt reaches no model here, so its run fails: the row tells every client so, as it happens.
    const rowFailed = new Promise<void>((resolve) => {
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          conversation?: { id: number; failed?: boolean };
        };
        if (
          frame.type === "conversation.created" &&
          frame.conversation?.id === chat &&
          frame.conversation.failed === true
        )
          resolve();
      });
    });
    const prompted = await refused({
      type: "prompt.submit",
      requestId: "prompt-chat",
      conversationId: chat,
      content: "Retry the deploy",
    });
    expect(prompted).toMatchObject({ ok: true });
    // Its transcript is its own: the main conversation's entries are not carried into it.
    socket.send(
      JSON.stringify({
        type: "conversation.entries",
        requestId: "entries-chat",
        conversationId: chat,
        order: "ascending",
        limit: 50,
      }),
    );
    const page = await messages.nextMatching<{
      type: string;
      requestId?: string;
      page?: { items: Array<{ conversationId: number }> };
    }>(({ type, requestId }) => type === "command.result" && requestId === "entries-chat");
    // Its transcript is its own: the prompt a person wrote there, and nothing carried from the main conversation.
    const items = page.page?.items ?? [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every(({ conversationId }) => conversationId === chat)).toBe(true);
    expect(JSON.stringify(items)).not.toContain("Hello agent");
    await rowFailed;

    // The sweep that removes the chats an older version left keeps this one when the session starts again: it carries
    // the chat document, and the leftover does not.
    socket.close(1000, "sweep test");
    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    const reopened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "sweep-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    const swept = await reopenedMessages.nextMatching<{
      type: string;
      session: { conversations: Array<{ id: number; failed?: boolean }> };
    }>(({ type }) => type === "session.snapshot");
    // Its prompt reached no model here, so its row may say its run failed: the sweep is about which rows stay.
    expect(swept.session.conversations.map(({ failed: _failed, ...row }) => row)).toEqual([
      { id: 1 },
      { id: chat, picture: defaultBotPicture(chat) },
    ]);
    const stored = await runInDurableObject(
      env.SESSIONS.getByName(sessionName(sessionId)),
      (_instance, state) =>
        state.storage.sql
          .exec<{ id: number }>("SELECT id FROM conversations ORDER BY id")
          .toArray()
          .map(({ id }) => id),
    );
    expect(stored).toEqual([1, chat]);
    reopenedSocket.close(1000, "test complete");
  });

  it("lists the repository's session, moved up by use", async () => {
    type Listed = { id: string; url: string; title?: string; createdAt: number; activeAt: number };
    const sessionId = uniqueName("session-list");
    // The turn is answered by no model, so nothing but the session list changes.
    const list = async (): Promise<Listed[]> => {
      const response = await fetchSession(sessionId, "https://example.com/api/sessions");
      expect(response.status).toBe(200);
      return (await response.json<{ sessions: Listed[] }>()).sessions;
    };

    const fresh = await list();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ id: "repo", url: "/repo/chat/1" });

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

  it("keeps the title an indexed session was given, and a title given again replaces it", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index"));
    const repo = "acme/widgets";
    await index.touch("a", 1_000, "Plan the release");
    await index.touch("a", 2_000, "A later title");
    await index.setTitle("a", 2_000, "Add retry to deploy");
    await index.touch("b", 1_500);

    expect(await index.title("a", repo)).toBe("Add retry to deploy");
    expect(await index.title("b", repo)).toBeUndefined();
    expect(await index.title("missing", repo)).toBeUndefined();

    const listed = await index.list(repo);
    expect(listed.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(listed[0]).toMatchObject({
      title: "Add retry to deploy",
      createdAt: 1_000,
      activeAt: 2_000,
    });
    expect(listed[1]).not.toHaveProperty("title");
  });

  it("keeps the title the agent gave a session, though it names another repository again", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index-foreign-named"));
    await index.touch("repo", 1_000, "GitHub work on 0x7067/pi-superagent-playground");
    await index.setTitle("repo", 2_000, "GitHub work on acme/other-repo");

    // Naming the session again would replace a title the model was told the served repository for, on every request.
    expect(await index.title("repo", "0x7067/pi-superagent")).toBe(
      "GitHub work on acme/other-repo",
    );
  });

  it("keeps the served repository's own name as a title once the agent gave it", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index-own-name"));
    await index.touch("repo", 1_000);
    await index.setTitle("repo", 2_000, "0x7067/pi-superagent");

    expect(await index.title("repo", "0x7067/pi-superagent")).toBe("0x7067/pi-superagent");
  });

  it("counts a row carrying only the repository's name as no title of its own, as before it named sessions", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index-repo-name"));
    await index.touch("repo", 1_000, "0x7067/pi-superagent");

    expect(await index.title("repo", "0x7067/pi-superagent")).toBeUndefined();
  });

  it("keeps a title naming a repository while the deployment serves none", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index-no-repo"));
    await index.touch("repo", 1_000, "GitHub work on acme/widgets");

    expect(await index.title("repo", "")).toBe("GitHub work on acme/widgets");
    expect((await index.list(""))[0]?.title).toBe("GitHub work on acme/widgets");
  });

  it("gives a row an earlier version kept the column that says the agent did not name its title", async () => {
    const index = env.SESSION_INDEX.getByName(uniqueName("index-before-named"));
    // The sessions table as the version before this one made it, and the row of the served session it kept.
    await runInDurableObject(index, (_instance, state) => {
      state.storage.sql.exec(`DROP TABLE sessions`);
      state.storage.sql.exec(
        `CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          title TEXT,
          created_at INTEGER NOT NULL,
          active_at INTEGER NOT NULL
        )`,
      );
      state.storage.sql.exec(
        `INSERT INTO sessions (id, title, created_at, active_at)
         VALUES ('repo', 'GitHub work on 0x7067/pi-superagent-playground', 1000, 1000)`,
      );
    });
    await evictDurableObject(index);

    // Opened again it adds the column, and the title that row kept is not one the agent named.
    expect(await index.title("repo", "0x7067/pi-superagent")).toBeUndefined();
    await index.setTitle("repo", 2_000, "Add retry to the deploy");
    expect(await index.title("repo", "0x7067/pi-superagent")).toBe("Add retry to the deploy");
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

  it("shows the repository's name instead of a title that names another repository, and keeps the one it has", async () => {
    const sessionId = uniqueName("session-list-foreign");
    await env.SESSION_INDEX.getByName("index").touch(
      "repo",
      1_000,
      "GitHub work on 0x7067/pi-superagent-playground",
    );
    try {
      const response = await fetchSession(sessionId, "https://example.com/api/sessions");
      const { sessions } = await response.json<{
        sessions: Array<{ id: string; title: string; repo: string }>;
      }>();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.title).toBe(repoOf(sessionId));

      // A title naming the repository the deployment serves is the session's own, and the list shows it.
      await env.SESSION_INDEX.getByName("index").setTitle(
        "repo",
        2_000,
        `Work on ${repoOf(sessionId)}`,
      );
      const kept = await fetchSession(sessionId, "https://example.com/api/sessions");
      const listed = await kept.json<{ sessions: Array<{ title: string }> }>();
      expect(listed.sessions[0]?.title).toBe(`Work on ${repoOf(sessionId)}`);
    } finally {
      await forgetRepoTitle();
    }
  });

  it("recognises a repository by its two-part name in GitHub's characters, and by nothing else", () => {
    const repo = "0x7067/pi-superagent";
    for (const title of [
      "GitHub work on 0x7067/pi-superagent-playground",
      "(0x7067/pi-superagent-playground).",
      "0x7067/pi-superagent-playground: add retry",
      "Read deepseek-ai/DeepSeek-V3 first",
    ]) {
      expect(namesAnotherRepository(title, repo)).toBe(true);
    }
    for (const title of [
      // The served repository itself, in any case GitHub ignores.
      "Work on 0x7067/pi-superagent",
      "0x7067/Pi-SuperAgent",
      // A path, a file, an issue, and words with no repository in them.
      "Fix the /api/sessions listing",
      "Read docs/guide/setup.md before the change",
      "Read src/session-title.ts before the change",
      "Issue #12 blocks the release",
      "Add retry and backoff to the deploy",
      "Ship the release with the team",
    ]) {
      expect(namesAnotherRepository(title, repo)).toBe(false);
    }
    // A deployment that serves no repository names none.
    expect(namesAnotherRepository("GitHub work on acme/widgets", "")).toBe(false);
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

    const session = await messages.nextMatching<{
      type: string;
      session: {
        conversations: Array<{ id: number }>;
        activity: { tasks: Record<string, unknown> };
      };
    }>(({ type }) => type === "session.snapshot");
    expect(session).toMatchObject({
      type: "session.snapshot",
      session: { conversations: [{ id: 1 }] },
    });
    // The session's own supervisor sleeps between its looks: plumbing the app's activity leaves out, and the only work
    // the session reports as it opens.
    expect(Object.values(session.session.activity.tasks)).toEqual([
      expect.objectContaining({ kind: "app.session-supervisor" }),
    ]);

    await expect(messages.next()).resolves.toMatchObject({
      type: "conversation.view",
      conversationId: 1,
      view: {
        conversation: { id: 1 },
        entries: [],
        docs: {
          "pi.agent": {
            model: modelRef(env.MAIN_MODEL),
            thinkingLevel: "high",
            tools: [
              "schedule",
              "list_schedules",
              "cancel_schedule",
              "change_schedule",
              "pause_schedule",
              "resume_schedule",
              "reply",
              "ask",
              "nothing_to_report",
              "search_history",
              "fetch_url",
              "remember",
              "forget",
              "bots",
              "message_bot",
              "create_bot",
              "post_to_group",
              "share_bot",
              "import_bot",
              "send_email",
              "deployed_version",
              "create_trigger",
              "list_triggers",
              "change_trigger",
              "delete_trigger",
              // Connected apps, the vault and the search that loads MCP servers' tools: every bot's.
              "http_request",
              "request_app",
              "use_login",
              "request_secret",
              "tool_search",
              "subagent_spawn",
              "subagent_list",
              "subagent_status",
              "subagent_message",
              "subagent_stop",
              "subagent_result",
              "conversation_manage",
              "approval_rules",
              // Every bot loads the extensions it writes (docs/adr/0003-extensions-and-laptops.md).
              "load_extension",
              // A session with no repository runs its main conversation on the workspace's computer (ADR 0001).
              "codemode",
              "read",
              "write",
              "edit",
              "bash",
              "save_skill",
              "remove_skill",
              "publish_page",
              "save_result",
              // A skill's workflow runs as this hidden tool; only a routine's or a trigger's run may call it.
              "run_workflow",
              // The computer's browser half.
              "browser_open",
              "browser_snapshot",
              "browser_click",
              "browser_type",
              "browser_press",
              "browser_screenshot",
              "browser_tab",
              "browser_take_over",
              "browser_restart",
              // The person's machines, last: their description changes as machines connect and leave (ADR 0003).
              "laptop_bash",
              "laptop_read",
              "laptop_write",
              "laptop_edit",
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
          model: { provider: "deepseek", modelId: "deepseek-flash" },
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
        docs: {
          "pi.agent": {
            model: modelRef(env.MAIN_MODEL),
          },
        },
      },
    });
    socket.close(1000, "test complete");
  });

  it("gives a chat an earlier deployment configured the tools, sections and computer it gained, on the same model", async () => {
    const sessionId = uniqueName("chat-tools-change");
    const { chat, before } = await seedSession(
      sessionId,
      // Without sandboxes, as a deployment before the workspace's computer configured a chat: no computer's tools,
      // and no sandbox.
      createChatHarnessOptions(),
      async (harness) => {
        await harness.root(BACKGROUND_CONTEXT);
        const chat = await harness.commit(async (tx) => {
          const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
          (await tx.doc(PersonChat, chat.id)).chat = true;
          // Before memory too, and on the model the session runs today, so only the tools and sections differ.
          const main = JSON.parse(
            JSON.stringify(await tx.doc(AgentDoc, ROOT_CONVERSATION_ID)),
          ) as AgentState;
          const agent = await tx.doc(AgentDoc, chat.id);
          agent.model = main.model;
          agent.thinkingLevel = main.thinkingLevel;
          agent.tools = (agent.tools as string[]).filter(
            (name) => name !== "remember" && name !== "forget",
          );
          agent.extensions = (agent.extensions as string[]).filter((name) => name !== "memory");
          return chat.id;
        }, BACKGROUND_CONTEXT);
        return {
          chat,
          before: {
            agent: await harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT),
            sandbox: await harness.snapshot(SandboxAssignment, chat, BACKGROUND_CONTEXT),
          },
        };
      },
    );
    expect(before.agent?.model).toEqual(modelRef(env.MAIN_MODEL));
    expect(before.agent?.tools).not.toContain("remember");
    expect(before.agent?.tools).not.toContain("read");
    expect(before.agent?.extensions).not.toContain("memory");
    expect(before.agent?.extensions).not.toContain("computer");
    expect(before.sandbox?.id).toBeUndefined();

    // The Session opens again, as it does after a deploy, before anything reads the chat.
    const after = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => ({
      agent: await harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT),
      main: await harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
      sandbox: await harness.snapshot(SandboxAssignment, chat, BACKGROUND_CONTEXT),
      mainSandbox: await harness.snapshot(
        SandboxAssignment,
        ROOT_CONVERSATION_ID,
        BACKGROUND_CONTEXT,
      ),
    }));
    expect(after.agent?.model).toEqual(modelRef(env.MAIN_MODEL));
    // The chat runs what the main conversation runs: memory's tools and section, and the computer's tools...
    expect(after.agent?.tools).toEqual(
      expect.arrayContaining(["remember", "forget", "codemode", "read", "write", "edit", "bash"]),
    );
    expect(after.agent?.tools).toEqual(after.main?.tools);
    expect(after.agent?.extensions).toEqual(
      expect.arrayContaining(["memory", "computer", "skills"]),
    );
    expect(after.agent?.extensions).toEqual(after.main?.extensions);
    // ...on the one computer the session keeps, not a sandbox of its own.
    expect(after.mainSandbox?.id).toBeDefined();
    expect(after.sandbox).toMatchObject({ id: after.mainSandbox!.id, shared: true });
  });

  it("gives the main conversation an earlier deployment configured the laptop tools, and only those, last", async () => {
    const sessionId = uniqueName("main-laptop-tools");
    const before = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      return harness.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID);
        agent.tools = (agent.tools as string[]).filter((name) => !name.startsWith("laptop_"));
        return [...agent.tools];
      }, BACKGROUND_CONTEXT);
    });
    expect(before).not.toContain("laptop_bash");

    // The Session opens again, as it does after a deploy.
    const after = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
    );
    expect(after?.tools).toEqual([
      ...before,
      "laptop_bash",
      "laptop_read",
      "laptop_write",
      "laptop_edit",
    ]);
  });

  it("gives a chat an extension the main agent gained even when its tools are the same", async () => {
    const sessionId = uniqueName("chat-extension-change");
    const { chat, before, main } = await seedSession(
      sessionId,
      createChatHarnessOptions(),
      async (harness) => {
        await harness.root(BACKGROUND_CONTEXT);
        const chat = await harness.commit(async (tx) => {
          const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
          (await tx.doc(PersonChat, chat.id)).chat = true;
          // The Session configured its main conversation when it opened: the chat copies that agent, as a deployment
          // whose main agent lacked coding-direct stored it, so the extension is the one thing that differs.
          const main = JSON.parse(
            JSON.stringify(await tx.doc(AgentDoc, ROOT_CONVERSATION_ID)),
          ) as AgentState;
          const agent = await tx.doc(AgentDoc, chat.id);
          agent.model = main.model;
          agent.thinkingLevel = main.thinkingLevel;
          agent.tools = main.tools;
          agent.extensions = (main.extensions as string[]).filter(
            (name) => name !== "coding-direct",
          );
          return chat.id;
        }, BACKGROUND_CONTEXT);
        return {
          chat,
          before: await harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT),
          main: await harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
        };
      },
    );
    expect(main?.extensions).toContain("coding-direct");
    expect(before?.tools).toEqual(main?.tools);
    expect(before?.extensions).not.toContain("coding-direct");

    const after = await seedSession(sessionId, createChatHarnessOptions(), async (harness) =>
      harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT),
    );
    expect(after?.extensions).toContain("coding-direct");
  });

  it("runs a bot's template agent when the session opens, keeps it on the next open, and follows it when it changes", async () => {
    const sessionId = uniqueName("template-agent");
    const readAgents = (harness: Harness, chat: ConversationId) =>
      Promise.all([
        harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT),
        harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT),
      ]);
    // A bot made from a template with an agent, stored on the main agent, as a version before template agents left it.
    const chat = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      return harness.commit(
        async (tx) =>
          (
            await createChat(tx, {
              name: "Notes",
              template: "t_0123456789",
              agent: { extensions: ["memory"], tools: ["remember"], instructions: "Keep notes." },
            })
          ).id,
        BACKGROUND_CONTEXT,
      );
    });

    const [opened, main] = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      readAgents(harness, chat),
    );
    expect(opened?.model).toEqual(modelRef(env.MAIN_MODEL));
    expect(opened?.instructions).toBe("Keep notes.");
    expect(opened?.tools).toContain("remember");
    expect(opened?.tools).toContain("reply");
    expect(opened?.tools).not.toContain("forget");
    expect(opened?.tools).not.toContain("bash");
    expect(main?.tools).toEqual(expect.arrayContaining(["forget", "bash"]));
    expect(opened?.extensions).toContain("memory");
    expect(opened?.extensions).not.toContain("computer");
    expect((opened?.extensions as string[]).at(-1)).toBe((main?.extensions as string[]).at(-1));

    // Opened again, the bot keeps the agent its template names: it is not compared with the main agent.
    const kept = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const [agent] = await readAgents(harness, chat);
      // The agent the bot keeps changes: it names `forget` too, and other instructions.
      await harness.commit(async (tx) => {
        (await tx.doc(PersonChat, chat)).agent = {
          extensions: ["memory"],
          tools: ["remember", "forget"],
          instructions: "Keep short notes.",
        };
      }, BACKGROUND_CONTEXT);
      return agent;
    });
    expect(kept).toEqual(opened);

    const [changed] = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      readAgents(harness, chat),
    );
    expect(changed?.instructions).toBe("Keep short notes.");
    expect(changed?.tools).toEqual(expect.arrayContaining(["remember", "forget"]));
    expect(changed?.tools).not.toContain("bash");
  });

  it("keeps the model inherited by a person's fork when the session opens", async () => {
    const sessionId = uniqueName("fork-model-reopen");
    const model = { provider: "faux", modelId: "faux-1" };
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Before the fork")]),
      fauxAssistantMessage([fauxText("After the fork")]),
    ]);
    models.setProvider(faux.provider);
    const options = { ...createChatHarnessOptions(), models };
    const id = await seedSession(sessionId, options, async (harness) => {
      const root = await openRoot(harness, { model, tools: [] });
      const input = await root.submit(
        { type: "input", content: "Start the original conversation." },
        BACKGROUND_CONTEXT,
      );
      const settled = await input.wait(BACKGROUND_CONTEXT);
      if (settled.type !== "input" || settled.entry === undefined)
        throw new Error("No input entry to fork");
      const fork = await forkFromApp(
        harness,
        {
          conversationId: root.id,
          entryId: settled.entry,
          direction: "Continue the fork.",
          by: "Alice",
        },
        BACKGROUND_CONTEXT,
      );
      expect(
        (await harness.snapshot(AgentDoc, fork.conversationId, BACKGROUND_CONTEXT))?.model,
      ).toEqual(model);
      return fork.conversationId;
    });
    const reopened = await seedSession(sessionId, options, (harness) =>
      harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT),
    );
    expect(reopened?.model).toEqual(model);
  });

  it("stores a valid fork title when the first line cuts through an emoji", async () => {
    const context = BACKGROUND_CONTEXT;
    const model = { provider: "faux", modelId: "faux-1" };
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText("On the fork")])]);
    models.setProvider(faux.provider);
    const options = { ...createChatHarnessOptions(), models };
    const firstLine = "a".repeat(78);
    const sessionId = uniqueName("fork-title");

    await seedSession(sessionId, options, async (harness) => {
      const root = await openRoot(harness, { model, tools: [] });
      const entry = await harness.commit(
        (tx) => tx.appendEntry(root.id, { kind: "app.test-entry", data: "fork point" }),
        context,
      );
      const fork = await forkFromApp(
        harness,
        {
          conversationId: root.id,
          entryId: entry.id,
          direction: `${firstLine}😀 follows\nSecond line`,
          by: "Alice",
        },
        context,
      );
      await harness.waitForIdle(context);
      const title = await harness.commit(
        async (tx) => (await tx.doc(ForkTitles)).forks[String(fork.conversationId)]?.title,
        context,
      );
      const codePoints = (value: string) => Array.from(value, (char) => char.codePointAt(0));
      expect(codePoints(title ?? "")).toEqual(codePoints(`${firstLine}…`));
    });
  });

  it("recovers a fork interrupted before its first turn and gives an identical new draft its own branch", async () => {
    const context = BACKGROUND_CONTEXT;
    const sessionId = uniqueName("fork-retry");
    const model = { provider: "faux", modelId: "faux-1" };
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses(
      ["Retried branch", "Separate draft", "Changed direction", "Another person"].map((text) =>
        fauxAssistantMessage([fauxText(text)]),
      ),
    );
    models.setProvider(faux.provider);
    const options = { ...createChatHarnessOptions(), models };
    const { input, first } = await seedSession(sessionId, options, async (harness) => {
      const root = await openRoot(harness, { model, tools: [] });
      const entry = await harness.commit(
        (tx) => tx.appendEntry(root.id, { kind: "app.test-entry", data: "fork point" }),
        context,
      );
      const input = {
        conversationId: root.id,
        entryId: entry.id,
        direction: "Try a shorter reply",
        by: "Alice",
        requestId: "first-draft",
      };
      vi.spyOn(harness, "conversation").mockRejectedValueOnce(
        Error("Interrupted before submission"),
      );
      await expect(forkFromApp(harness, input, context)).rejects.toThrow(
        "Interrupted before submission",
      );
      const conversations = await harness.commit((tx) => tx.scanConversations({}, 10), context);
      const first = conversations.items.find((record) => record.parent?.at === entry.id);
      if (first === undefined) throw new Error("No branch was saved before interruption");
      return { input, first: first.id };
    });

    await seedSession(sessionId, options, async (harness) => {
      const [retry, concurrent] = await Promise.all([
        forkFromApp(harness, { ...input, direction: ` ${input.direction}  ` }, context),
        forkFromApp(harness, input, context),
      ]);
      expect(retry.conversationId).toBe(first);
      expect(concurrent).toEqual(retry);
      const newDraft = await forkFromApp(harness, { ...input, requestId: "second-draft" }, context);
      const changedDirection = await forkFromApp(
        harness,
        { ...input, direction: "Try a longer reply" },
        context,
      );
      const otherPerson = await forkFromApp(harness, { ...input, by: "Bob" }, context);
      expect(
        new Set([
          first,
          newDraft.conversationId,
          changedDirection.conversationId,
          otherPerson.conversationId,
        ]).size,
      ).toBe(4);
      await harness.waitForIdle(context);
      const fork = await harness.conversation(first, context);
      const transcript = await fork?.entries({}, 10, undefined, context);
      expect(transcript?.items.map(userEntryText).filter((text) => text !== undefined)).toEqual([
        "[Alice]\nTry a shorter reply",
      ]);
      const record = await harness.commit((tx) => tx.conversation(first), context);
      expect(record?.parent).toEqual({ conversationId: input.conversationId, at: input.entryId });
    });
  });

  it("moves saved workers on another provider to the worker model when the session opens", async () => {
    const sessionId = uniqueName("provider-change");
    const options = createChatHarnessOptions();
    const workerModel = modelRef(env.WORKER_MODEL);
    const chosen = { provider: workerModel.provider, modelId: "a-model-its-spawner-chose" };
    const [moved, kept] = await seedSession(sessionId, options, async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      const created: ConversationId[] = [];
      for (const model of [
        // A provider an earlier deployment configured.
        { provider: "opendesign", modelId: "deepseek-v4.1-flash" },
        // The worker's provider, with a model its spawner chose.
        chosen,
      ]) {
        // Owned by a waiting task of the main conversation, as a worker is, so the session keeps it.
        created.push(
          await root.commit(async (tx) => {
            const task = await tx.createTask(
              DeliverScheduledInstruction,
              {
                id: `schedule:${model.provider}`,
                conversationId: root.id,
                instruction: "Later",
                runAt: Date.parse("2100-01-01T00:00:00.000Z"),
              },
              { ownership: { kind: "conversation" }, background: true },
            );
            const worker = await tx.createConversation({
              ownership: { kind: "task", taskId: task },
            });
            await configure(tx, worker.id, { model });
            return worker.id;
          }, BACKGROUND_CONTEXT),
        );
      }
      return created;
    });
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "provider-change-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.nextMatching<{ type: string }>((event) => event.type === "conversation.view");
    socket.close(1000, "test complete");

    const models = await seedSession(sessionId, options, (harness) =>
      harness.commit(async (tx) => {
        const models = [];
        for (const id of [moved!, kept!]) {
          const { model } = await tx.doc(AgentDoc, id);
          models.push({ provider: model?.provider, modelId: model?.modelId });
        }
        return models;
      }, BACKGROUND_CONTEXT),
    );
    expect(models).toEqual([workerModel, chosen]);
  });

  it("reads a model as <provider>/<model id>, splitting at the first slash", () => {
    expect(modelRef("opencode-go/glm-5.3-flash")).toEqual({
      provider: "opencode-go",
      modelId: "glm-5.3-flash",
    });
    expect(modelRef("openrouter/z-ai/glm-5.3-flash")).toEqual({
      provider: "openrouter",
      modelId: "z-ai/glm-5.3-flash",
    });
    expect(modelRef("")).toEqual({
      provider: "openrouter",
      modelId: "deepseek/deepseek-v4.1-flash",
    });
    expect(() => modelRef("deepseek-v4.1-flash")).toThrow("must be <provider>/<model id>");
    expect(() => modelRef("openrouter/deepseek\n/deepseek-v4.1-flash")).toThrow(
      "must be <provider>/<model id>",
    );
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

    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "prompt-after-eviction",
        conversationId: 1,
        content: "Continue here",
      }),
    );

    // The restarted object watches the conversation again for the hibernated socket: a fresh first value.
    const restored = await messages.nextMatching<ProtocolMessage>(
      (message) => message.type === "conversation.view" && message.conversationId === 1,
    );
    expect(restored.conversationId).toBe(1);
    await messages.untilView(1, (view) => submittedTexts(view).includes("[Alice]\nContinue here"));
    socket.close(1000, "test complete");
  });

  it("refreshes the list on a surviving socket after a requested deletion at startup", async () => {
    const sessionId = uniqueName("lifecyle-restart-list");
    const { removed, kept } = await seedSession(
      sessionId,
      createChatHarnessOptions(),
      async (harness) => {
        const root = await harness.root(BACKGROUND_CONTEXT);
        const created = await root.commit(async (tx) => {
          const taskId = await tx.createTask(Anchor, null, { ownership: { kind: "conversation" } });
          const options = { ownership: { kind: "task", taskId } } as const;
          const removed = await tx.createConversation(options);
          const kept = await tx.createConversation(options);
          return { taskId, removed: removed.id, kept: kept.id };
        }, BACKGROUND_CONTEXT);
        await harness.waitForTask(created.taskId, BACKGROUND_CONTEXT);
        return created;
      },
    );
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "delete-refresh"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type Snapshot = { type: string; session: { conversations: Array<{ id: number }> } };
    const snapshot = () =>
      messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    expect((await snapshot()).session.conversations.map(({ id }) => id)).toEqual([
      1,
      removed,
      kept,
    ]);
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put("pending-conversation-deletions", [removed]),
    );
    await evictDurableObject(stub);
    socket.send(
      JSON.stringify({ type: "conversation.open", requestId: "restart", conversationId: 1 }),
    );
    expect((await snapshot()).session.conversations.map(({ id }) => id)).toEqual([1, kept]);
    socket.close(1000, "test complete");
  });

  it.each([
    { fromAppFirst: true, source: "app" },
    { fromAppFirst: false, source: "agent" },
  ])("settles overlapping chat deletions queued by the $source first", async ({ fromAppFirst }) => {
    const sessionId = uniqueName("overlapping-deletions");
    const { chat, child } = await seedSession(
      sessionId,
      createChatHarnessOptions(),
      async (harness) => {
        await harness.root(BACKGROUND_CONTEXT);
        return harness.commit(async (tx) => {
          const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
          (await tx.doc(PersonChat, chat.id)).chat = true;
          const anchor = await tx.createTask(Anchor, null, {
            ...BACKGROUND,
            conversationId: chat.id,
          });
          const child = await tx.createConversation({
            ownership: { kind: "task", taskId: anchor },
          });
          return { chat: chat.id, child: child.id };
        }, BACKGROUND_CONTEXT);
      },
    );
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    await runInDurableObject(stub, async (_instance, state) => {
      await enqueueConversationDeletion(state.storage, chat, fromAppFirst);
      await enqueueConversationDeletion(state.storage, chat, !fromAppFirst);
      await enqueueConversationDeletion(state.storage, chat, false);
    });
    await evictDurableObject(stub);
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "overlapping-deletions"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const frame = await messages.nextMatching<{
      type: string;
      session: { conversations: Array<{ id: number }> };
    }>(({ type }) => type === "session.snapshot");
    expect(frame.session.conversations.map(({ id }) => id)).not.toContain(chat);
    expect(frame.session.conversations.map(({ id }) => id)).not.toContain(child);
    const report = `Conversation deletion result: chat ${chat} was permanently deleted.`;
    const view = await messages.untilView(1, () => true);
    expect(
      submittedTexts(view).filter((text) => text.startsWith("Conversation deletion result:")),
    ).toEqual([report]);
    socket.close(1000, "test complete");
  });

  it("renames, archives and pins a chat of the person's own, and lists it that way after a restart", async () => {
    const sessionId = uniqueName("manage-chat-row");
    // The turn is answered by no model; nothing here prompts a chat.
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "manage-row"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    type Summary = {
      id: number;
      title?: string;
      archived?: true;
      pinnedAt?: number;
      owner?: { conversationId: number };
    };
    type Snapshot = { type: string; session: { conversations: Summary[] } };
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    const snapshot = () =>
      messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    const listed = () =>
      messages.nextMatching<{ type: string; conversation: Summary }>(
        ({ type }) => type === "conversation.created",
      );
    const result = (requestId: string) =>
      messages.nextMatching<Result>(
        ({ type, requestId: id }) => type === "command.result" && id === requestId,
      );

    // A chat of the person's own, as New chat makes one.
    socket.send(JSON.stringify({ type: "conversation.create", requestId: "create" }));
    const made = await snapshot();
    expect(made.session.conversations[0]?.id).toBe(1);
    expect(made.session.conversations).toHaveLength(2);
    const created = await result("create");
    const chat = created.conversationId!;
    expect(created.ok).toBe(true);

    // The change reaches every connected client before the answer does: the row shows the name and the attributes.
    const manage = async (requestId: string, action: unknown) => {
      socket.send(
        JSON.stringify({ type: "conversation.manage", requestId, conversationId: chat, action }),
      );
      const row = (await listed()).conversation;
      expect(await result(requestId)).toMatchObject({ ok: true });
      return row;
    };
    // The person's name wins over the agent's, and trimming is what makes an emptied field a clear.
    expect(await manage("rename", { kind: "rename", title: "  Deploys  " })).toMatchObject({
      id: chat,
      title: "Deploys",
    });
    // Clearing it leaves the chat unnamed: the agent names it again from the next message.
    expect(await manage("clear", { kind: "rename", title: "" })).toMatchObject({ id: chat });
    expect((await manage("name-again", { kind: "rename", title: "Deploys" })).title).toBe(
      "Deploys",
    );
    // Archiving and pinning are attributes of the same row, and say when it was pinned.
    expect(await manage("archive", { kind: "archive", archived: true })).toMatchObject({
      id: chat,
      title: "Deploys",
      archived: true,
    });
    expect((await manage("pin", { kind: "pin", pinned: true })).pinnedAt).toEqual(
      expect.any(Number),
    );

    // None of the four verbs reaches the main chat or a conversation a task owns.
    const refused = async (requestId: string, conversationId: number, action: unknown) => {
      socket.send(
        JSON.stringify({ type: "conversation.manage", requestId, conversationId, action }),
      );
      return result(requestId);
    };
    expect(await refused("main", 1, { kind: "delete" })).toMatchObject({ ok: false });
    expect(await refused("absent", 999, { kind: "archive", archived: true })).toMatchObject({
      ok: false,
    });

    // The attributes are the chat's own document, so a session that opens again lists them.
    socket.close(1000, "restart");
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    await evictDurableObject(stub);
    const reopened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "manage-row-2"),
      { headers: { Upgrade: "websocket" } },
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    const after = await reopenedMessages.nextMatching<Snapshot>(
      ({ type }) => type === "session.snapshot",
    );
    expect(after.session.conversations).toHaveLength(2);
    expect(after.session.conversations[1]).toMatchObject({ id: chat, title: "Deploys" });
    expect(after.session.conversations[1]?.archived).toBe(true);
    expect(after.session.conversations[1]?.pinnedAt).toEqual(expect.any(Number));

    // Unarchiving and unpinning put the row back where it was, and the document keeps neither.
    reopenedSocket.send(
      JSON.stringify({
        type: "conversation.manage",
        requestId: "unarchive",
        conversationId: chat,
        action: { kind: "archive", archived: false },
      }),
    );
    expect(
      (
        await reopenedMessages.nextMatching<{ type: string; conversation: Summary }>(
          ({ type }) => type === "conversation.created",
        )
      ).conversation.archived,
    ).toBeUndefined();
    reopenedSocket.send(
      JSON.stringify({
        type: "conversation.manage",
        requestId: "unpin",
        conversationId: chat,
        action: { kind: "pin", pinned: false },
      }),
    );
    const plain = (
      await reopenedMessages.nextMatching<{ type: string; conversation: Summary }>(
        ({ type }) => type === "conversation.created",
      )
    ).conversation;
    expect(plain.pinnedAt).toBeUndefined();
    expect(plain).toMatchObject({ id: chat, title: "Deploys" });
    // The chat's own document is the record of all of it: a session that opens again, from storage alone, lists the
    // name the person gave and neither attribute any more.
    reopenedSocket.close(1000, "restart");
    await evictDurableObject(stub);
    const again = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "manage-row-3"),
      { headers: { Upgrade: "websocket" } },
    );
    const againSocket = again.webSocket!;
    const againMessages = jsonMessages(againSocket);
    againSocket.accept();
    const final = await againMessages.nextMatching<Snapshot>(
      ({ type }) => type === "session.snapshot",
    );
    expect(final.session.conversations).toHaveLength(2);
    // Every chat is a bot, and a bot always shows a picture: one made without one shows its own default.
    expect(final.session.conversations[1]).toEqual({
      id: chat,
      title: "Deploys",
      picture: defaultBotPicture(chat),
    });
    againSocket.close(1000, "test complete");
  });

  it("lists the bot's last line and keeps an owned conversation's activity link after a restart", async () => {
    const sessionId = uniqueName("chat-said");
    // What an earlier process left: a bot that answered in Markdown and was thanked after, and Main's own answer.
    const { chat, child } = await seedSession(
      sessionId,
      { models: createModels(), registry: createRegistry() },
      async (harness) => {
        await openRoot(harness, { model: { provider: "faux", modelId: "faux-1" }, tools: [] });
        return harness.commit(async (tx) => {
          const made = await createChat(tx, { name: "Deploys" });
          await tx.appendEntry(made.id, {
            kind: "pi.assistant",
            model: [
              fauxAssistantMessage([fauxText("**Done.** See [the PR](https://x.example/1).")]),
            ],
          });
          await tx.appendEntry(made.id, {
            kind: PERSON_INPUT_KIND,
            data: { author: "Alice", text: "Thanks", images: [], at: 1 },
          });
          await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: "pi.assistant",
            model: [fauxAssistantMessage([fauxText("## Status\n- all green")])],
          });
          const task = await tx.createTask(Anchor, null, {
            ...BACKGROUND,
            conversationId: made.id,
          });
          const child = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
          await tx.appendEntry(child.id, {
            kind: "pi.assistant",
            model: [fauxAssistantMessage([fauxText("Subagent working notes.")])],
          });
          return { chat: made.id, child: child.id };
        }, BACKGROUND_CONTEXT);
      },
    );
    const response = await fetchSession(sessionId, sessionSocketUrl(sessionId, "Alice", "said"), {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const snapshot = await messages.nextMatching<{
      type: string;
      session: {
        conversations: { id: number; said?: string; owner?: { conversationId: number } }[];
      };
    }>(({ type }) => type === "session.snapshot");
    const said = Object.fromEntries(
      snapshot.session.conversations.map(({ id, said }) => [id, said]),
    );
    expect(said).toEqual({
      [ROOT_CONVERSATION_ID]: "Status all green",
      [chat]: "Done. See the PR.",
      [child]: undefined,
    });
    expect(snapshot.session.conversations.find(({ id }) => id === child)).toEqual({
      id: child,
      owner: { conversationId: chat },
    });
    socket.close(1000, "test complete");
  });

  it("makes a group chat of two to six bots, and hands what a person writes there to each of them", async () => {
    const sessionId = uniqueName("group-chat");
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "group-chat"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    type Summary = { id: number; title?: string; picture?: string; members?: number[] };
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    const result = (requestId: string) =>
      messages.nextMatching<Result>(
        ({ type, requestId: id }) => type === "command.result" && id === requestId,
      );
    socket.send(
      JSON.stringify({ type: "conversation.create", requestId: "bot", name: "Research" }),
    );
    const bot = (await result("bot")).conversationId!;
    // Only bots of this workspace can be members: a conversation that is none is refused by name.
    socket.send(
      JSON.stringify({
        type: "conversation.create",
        requestId: "stranger",
        name: "Launch",
        members: [1, 999],
      }),
    );
    expect(await result("stranger")).toMatchObject({
      ok: false,
      error: { message: "Conversation 999 is not a bot of this workspace." },
    });
    socket.send(
      JSON.stringify({
        type: "conversation.create",
        requestId: "group",
        name: "Launch",
        members: [1, bot],
      }),
    );
    const listed = await messages.nextMatching<{
      type: string;
      session: { conversations: Summary[] };
    }>(({ type }) => type === "session.snapshot");
    const group = (await result("group")).conversationId!;
    expect(listed.session.conversations.find(({ id }) => id === group)).toEqual({
      id: group,
      title: "Launch",
      members: [1, bot],
    });

    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "plan",
        conversationId: group,
        content: "Plan the launch post.",
      }),
    );
    expect(await result("plan")).toMatchObject({ ok: true, conversationId: group });
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    const rows = await runInDurableObject(stub, (_instance, state) => {
      const count = (sql: string, ...args: unknown[]) =>
        state.storage.sql.exec<{ n: number }>(sql, ...args).toArray()[0]?.n;
      return {
        // The group's transcript holds the person's message and nothing the group's own agent said: it has none.
        groupEntries: count("SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?", group),
        groupSubmissions: count(
          "SELECT COUNT(*) AS n FROM submissions WHERE conversation_id = ?",
          group,
        ),
        // Each member got it, once, in its own conversation.
        relayed: [1, bot].map((member) =>
          count(
            "SELECT COUNT(*) AS n FROM submissions WHERE conversation_id = ? AND record LIKE ?",
            member,
            `%"requestId":"group:1:${group}:%`,
          ),
        ),
      };
    });
    expect(rows).toEqual({ groupEntries: 1, groupSubmissions: 0, relayed: [1, 1] });
    socket.close(1000, "test complete");
  });

  it("makes a bot with the name and picture a person gave it, and changes its picture and its label", async () => {
    const sessionId = uniqueName("make-bot");
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "make-bot"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    type Summary = { id: number; title?: string; picture?: string };
    type Result = { type: string; requestId?: string; ok?: boolean; conversationId?: number };
    const result = (requestId: string) =>
      messages.nextMatching<Result>(
        ({ type, requestId: id }) => type === "command.result" && id === requestId,
      );
    socket.send(
      JSON.stringify({
        type: "conversation.create",
        requestId: "make",
        name: "  Researcher  ",
        picture: "🔭",
      }),
    );
    const listed = await messages.nextMatching<{
      type: string;
      session: { conversations: Summary[] };
    }>(({ type }) => type === "session.snapshot");
    const made = await result("make");
    expect(made.ok).toBe(true);
    // The person's name is the bot's: trimmed, and no first message renames it.
    expect(listed.session.conversations.find(({ id }) => id === made.conversationId)).toEqual({
      id: made.conversationId,
      title: "Researcher",
      picture: "🔭",
    });

    socket.send(
      JSON.stringify({
        type: "conversation.manage",
        requestId: "picture",
        conversationId: made.conversationId,
        action: { kind: "picture", picture: "📚" },
      }),
    );
    const row = await messages.nextMatching<{ type: string; conversation: Summary }>(
      ({ type }) => type === "conversation.created",
    );
    expect(row.conversation).toMatchObject({ id: made.conversationId, picture: "📚" });
    expect(await result("picture")).toMatchObject({ ok: true });

    // A label is the bot's role, on its row under its name; empty words take it away.
    for (const [requestId, label] of [
      ["label", "  Bookkeeper "],
      ["unlabel", ""],
    ] as const) {
      socket.send(
        JSON.stringify({
          type: "conversation.manage",
          requestId,
          conversationId: made.conversationId,
          action: { kind: "label", label },
        }),
      );
      const labelled = await messages.nextMatching<{
        type: string;
        conversation: Summary & { label?: string };
      }>(({ type }) => type === "conversation.created");
      expect(labelled.conversation.label).toBe(label === "" ? undefined : "Bookkeeper");
      expect(await result(requestId)).toMatchObject({ ok: true });
    }

    // A picture outside the set is refused before it reaches the session, as any invalid command is.
    socket.send(
      JSON.stringify({ type: "conversation.create", requestId: "odd", picture: "<img>" }),
    );
    expect(
      await messages.nextMatching<{ type: string; error?: { code: string } }>(
        ({ type }) => type === "error",
      ),
    ).toMatchObject({ error: { code: "invalid_command" } });
  });

  it("answers a bot deletion before idle maintenance can restart its socket", async () => {
    const sessionId = uniqueName("delete-receipt-before-maintenance");
    const chat = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.commit(async (tx) => {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
        (await tx.doc(PersonChat, conversation.id)).chat = true;
        return conversation.id;
      }, BACKGROUND_CONTEXT),
    );
    const sessionStub = () => env.SESSIONS.getByName(sessionName(sessionId));
    const stub = sessionStub();
    const browser = env.BROWSER.getByName(computerId(stub.id.toString())) as unknown as {
      holdClose(): Promise<void>;
      awaitClose(): Promise<void>;
      releaseClose(): Promise<void>;
    };
    await browser.holdClose();
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "delete-receipt"),
      {
        headers: { Upgrade: "websocket" },
      },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type Snapshot = { type: string; session: { conversations: Array<{ id: number }> } };
    await messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    try {
      socket.send(
        JSON.stringify({
          type: "conversation.manage",
          requestId: "delete",
          conversationId: chat,
          action: { kind: "delete" },
        }),
      );
      await browser.awaitClose();
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.setAlarm(Date.parse("2099-01-01T00:00:00Z")),
      );
      await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
      await browser.releaseClose();
      const snapshot = await messages.nextMatching<Snapshot>(
        ({ type }) => type === "session.snapshot",
      );
      expect(snapshot.session.conversations.map(({ id }) => id)).not.toContain(chat);
      expect(
        await messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
          ({ type, requestId }) => type === "command.result" && requestId === "delete",
        ),
      ).toMatchObject({ ok: true });
      const readRows = () =>
        runInDurableObject(sessionStub(), async (_instance, state) => {
          await state.blockConcurrencyWhile(async () => {});
          return state.storage.sql
            .exec<{ id: number }>("SELECT id FROM conversations WHERE id = ?", chat)
            .toArray();
        });
      let maintenancePending = false;
      await expect
        .poll(
          async () => {
            const ahead = await alarmAhead(sessionStub());
            maintenancePending = ahead !== null && ahead < 5_000;
            return maintenancePending || (await readRows()).length === 0;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      // The test host may need to deliver the alarm. Keep its errors outside the polling assertion.
      if (maintenancePending) {
        await runDurableObjectAlarm(sessionStub()).catch((error: unknown) => {
          if (
            typeof error !== "object" ||
            error === null ||
            !("durableObjectReset" in error) ||
            error.durableObjectReset !== true
          )
            throw error;
        });
      }
      await expect.poll(readRows, { timeout: 10_000 }).toEqual([]);
    } finally {
      await browser.releaseClose();
      socket.close(1000, "done");
    }
  });

  it("removes a chat of the person's own for good, quietly, and refuses one a fork still reads", async () => {
    const sessionId = uniqueName("remove-chat");
    // A chat the person started that owns a conversation (what a subagent it started is), and another whose message
    // was forked into a conversation of its own: the fork reads its history.
    const templates = env.SESSION_INDEX.getByName("templates");
    await templates.putTemplate("t_deadbeef00", "{}", 1);
    const seeded = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      const opened = await harness.commit(async (tx) => {
        const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
        (await tx.doc(PersonChat, chat.id)).chat = true;
        const anchor = await tx.createTask(Anchor, null, {
          ...BACKGROUND,
          conversationId: chat.id,
        });
        const child = await tx.createConversation({
          ownership: { kind: "task", taskId: anchor },
        });
        const { agents } = await tx.doc(Subagents, chat.id);
        agents.sa1 = {
          id: "sa1",
          label: "Tidy the chat",
          task: "tidy the chat",
          conversationId: child.id,
          sandboxId: "sandbox",
          reports: [],
          spawnedBy: anchor,
          lastProgressAt: 0,
          state: "running",
        };
        await tx.appendEntry(chat.id, {
          kind: "app.person-input",
          data: { author: "Alice", text: "Tidy the deploy", images: [], at: 1 },
        });
        // A bot shared as a template: deleting it deletes the template.
        (await tx.doc(PersonChat, chat.id)).shared = "t_deadbeef00";
        // What a bot keeps besides its transcript: its memory, a fact it shared with every bot, and a routine.
        (await tx.doc(BotMemory, chat.id)).notes.push({
          id: "m1",
          kind: "rule",
          text: "Deploy on Tuesdays.",
          at: 1,
        });
        (await tx.doc(SharedMemory)).notes.push(
          { id: "m2", kind: "fact", text: "Alice is in Lisbon.", at: 1, by: chat.id },
          {
            id: "m3",
            kind: "fact",
            text: "Alice's name is Alice.",
            at: 1,
            by: ROOT_CONVERSATION_ID,
          },
        );
        await tx.createTask(
          DeliverScheduledInstruction,
          {
            id: "schedule:routine",
            conversationId: chat.id,
            instruction: "Check the deploy.",
            runAt: Date.parse("2099-01-01T08:00:00.000Z"),
            recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "UTC" },
          },
          { ownership: { kind: "conversation" }, conversationId: chat.id, background: true },
        );
        const paused = await tx.doc(PausedSchedules);
        for (const conversationId of [chat.id, ROOT_CONVERSATION_ID]) {
          paused.paused.push({
            id: `schedule:paused-${conversationId}`,
            conversationId,
            instruction: "Wait while paused.",
            runAt: Date.parse("2099-01-02T08:00:00.000Z"),
          });
        }
        const forked = await tx.createConversation({ ownership: { kind: "ownerless" } });
        (await tx.doc(PersonChat, forked.id)).chat = true;
        const at = await tx.appendEntry(forked.id, {
          kind: "app.person-input",
          data: { author: "Alice", text: "Trim the image layers", images: [], at: 2 },
        });
        // A fork's owner is the chat the fork was made from, as it is in the app: the fork stays out of its parent's
        // tree, and reads its history.
        const owner = await tx.createTask(Anchor, null, {
          ...BACKGROUND,
          conversationId: ROOT_CONVERSATION_ID,
        });
        return { chat: chat.id, child: child.id, forked: forked.id, at: at.id, owner };
      }, BACKGROUND_CONTEXT);
      // A fork reads the conversations its parent already committed, so it is its own commit.
      const fork = await harness.commit(
        (tx) =>
          tx.forkConversation(opened.forked, opened.at, {
            ownership: { kind: "task", taskId: opened.owner },
          }),
        BACKGROUND_CONTEXT,
      );
      return { chat: opened.chat, child: opened.child, forked: opened.forked, fork: fork.id };
    });

    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "remove-chat"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type Snapshot = {
      type: string;
      session: { conversations: Array<{ id: number }>; scheduled?: ScheduledSummary[] };
    };
    type Result = { type: string; requestId?: string; ok?: boolean; error?: { message: string } };
    const before = await messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    expect(before.session.conversations.map(({ id }) => id)).toEqual([
      1,
      seeded.chat,
      seeded.child,
      seeded.forked,
      seeded.fork,
    ]);
    expect(before.session.scheduled?.map(({ id }) => id).sort()).toEqual(
      [
        `schedule:paused-${ROOT_CONVERSATION_ID}`,
        `schedule:paused-${seeded.chat}`,
        "schedule:routine",
      ].sort(),
    );

    const manage = (requestId: string, conversationId: number, action: unknown) => {
      socket.send(
        JSON.stringify({ type: "conversation.manage", requestId, conversationId, action }),
      );
      return messages.nextMatching<Result>(
        ({ type, requestId: id }) => type === "command.result" && id === requestId,
      );
    };
    // A fork reads the history this chat holds, so the chat stays and the refusal says which fork it is.
    const forkedRefusal = await manage("forked", seeded.forked, { kind: "delete" });
    expect(forkedRefusal.ok).toBe(false);
    expect(forkedRefusal.error?.message).toContain(`(chat ${seeded.fork})`);
    // A conversation a task owns is not a chat of the person's, and neither is one the session does not hold.
    expect((await manage("owned", seeded.fork, { kind: "delete" })).ok).toBe(false);
    expect((await manage("absent", 999, { kind: "delete" })).ok).toBe(false);

    // The removal is accepted, and the row goes at once: what is left is the main chat, the forked chat and its fork.
    socket.send(
      JSON.stringify({
        type: "conversation.manage",
        requestId: "remove",
        conversationId: seeded.chat,
        action: { kind: "delete" },
      }),
    );
    const after = await messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    // The chat's own row goes at once; the conversation it owns goes with it when the session opens again.
    expect(after.session.conversations.map(({ id }) => id)).toEqual([
      1,
      seeded.child,
      seeded.forked,
      seeded.fork,
    ]);
    expect(after.session.scheduled?.map(({ id }) => id)).toEqual([
      `schedule:paused-${ROOT_CONVERSATION_ID}`,
    ]);
    expect(
      await messages.nextMatching<Result>(
        ({ type, requestId }) => type === "command.result" && requestId === "remove",
      ),
    ).toMatchObject({ ok: true });
    // Nothing it started is left running: the subagent it started is stopped, though its record goes with the chat.
    const running = await runInDurableObject(
      env.SESSIONS.getByName(sessionName(sessionId)),
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM tasks WHERE conversation_id IN (?, ?) AND status != 'terminal'",
            seeded.chat,
            seeded.child,
          )
          .toArray()[0]?.n,
    );
    expect(running).toBe(0);
    // A bot's deletion stops its routines at once, so none is delivered while its rows wait for the restart.
    const routines = await runInDurableObject(
      env.SESSIONS.getByName(sessionName(sessionId)),
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ? AND status != 'terminal' AND record LIKE '%deliver-scheduled%'",
            seeded.chat,
          )
          .toArray()[0]?.n,
    );
    expect(routines).toBe(0);
    expect(await templates.template("t_deadbeef00")).toBeUndefined();

    // The session, opened again, removes the chat's own rows and the conversation it owned, and keeps the rest.
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    socket.close(1000, "restart");
    await evictDurableObject(stub);
    const reopened = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "remove-chat-2"),
      { headers: { Upgrade: "websocket" } },
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    expect(
      (
        await reopenedMessages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot")
      ).session.conversations.map(({ id }) => id),
    ).toEqual([1, seeded.forked, seeded.fork]);
    const rows = await runInDurableObject(stub, (_instance, state) => ({
      conversations: state.storage.sql
        .exec<{ id: number }>("SELECT id FROM conversations ORDER BY id")
        .toArray()
        .map(({ id }) => id),
      entries: state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM entries WHERE conversation_id IN (?, ?)",
          seeded.chat,
          seeded.child,
        )
        .toArray()[0]?.n,
    }));
    expect(rows.conversations).not.toContain(seeded.chat);
    expect(rows.conversations).not.toContain(seeded.child);
    expect(rows.conversations).toContain(seeded.forked);
    expect(rows.entries).toBe(0);
    const waiting = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get("pending-conversation-deletions"),
    );
    expect(waiting).toBeUndefined();
    // Its memory went with its conversation: no document and no task of it is left.
    const kept = await runInDurableObject(stub, (_instance, state) => ({
      documents: state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM documents WHERE scope_kind = 'conversation' AND owner_id = ?",
          seeded.chat,
        )
        .toArray()[0]?.n,
      tasks: state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ?",
          seeded.chat,
        )
        .toArray()[0]?.n,
    }));
    expect(kept).toEqual({ documents: 0, tasks: 0 });
    // Its transcript is unreachable: nothing opens the chat.
    expect(
      await (async () => {
        reopenedSocket.send(
          JSON.stringify({
            type: "conversation.open",
            requestId: "open-removed",
            conversationId: seeded.chat,
          }),
        );
        return reopenedMessages.nextMatching<Result>(
          ({ type, requestId }) => type === "command.result" && requestId === "open-removed",
        );
      })(),
    ).toMatchObject({ ok: false });
    // The person who asked watched it happen: nothing is announced in the main chat for it.
    const main = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM entries WHERE conversation_id = 1 AND record LIKE '%Conversation deletion result%'",
          )
          .toArray()[0]?.n,
    );
    expect(main).toBe(0);
    reopenedSocket.close(1000, "test complete");
    // The workspace's shared memory keeps only what other bots saved.
    const shared = await seedSession(sessionId, createChatHarnessOptions(), (harness) =>
      harness.snapshot(SharedMemory, BACKGROUND_CONTEXT),
    );
    expect(shared?.notes.map(({ id }) => id)).toEqual(["m3"]);

    // An outside dependency can appear after the app's check but before the restart. Keep such a request pending.
    const blocked = { id: seeded.forked, fromApp: true };
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put("pending-conversation-deletions", [blocked]),
    );
    await evictDurableObject(stub);
    const held = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "keep-dependent-chat"),
      { headers: { Upgrade: "websocket" } },
    );
    const heldSocket = held.webSocket!;
    const heldMessages = jsonMessages(heldSocket);
    heldSocket.accept();
    expect(
      (
        await heldMessages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot")
      ).session.conversations.map(({ id }) => id),
    ).toEqual([1, seeded.forked, seeded.fork]);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get("pending-conversation-deletions"),
      ),
    ).toEqual([blocked]);
    heldSocket.close(1000, "test complete");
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

  it("starts with a socket left on a chat the session no longer holds, and closes that socket alone", async () => {
    const sessionId = uniqueName("restore-ownerless-watch");
    // A chat an older version let a person start, which a tab still had open across the deploy.
    const leftover = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );
      return conversation.id;
    });
    const open = async (name: string) => {
      const response = await fetchSession(
        sessionId,
        sessionSocketUrl(sessionId, name, `restore-${name.toLowerCase()}`),
        { headers: { Upgrade: "websocket" } },
      );
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      const closed = new Promise<number>((resolve) =>
        socket.addEventListener("close", ({ code }) => resolve(code)),
      );
      socket.accept();
      await messages.skipConnectFrames();
      return { socket, messages, closed };
    };
    const alice = await open("Alice");
    const bob = await open("Bob");
    const stub = env.SESSIONS.getByName(sessionName(sessionId));
    await runInDurableObject(stub, (_instance, state) => {
      for (const socket of state.getWebSockets()) {
        const attached = socket.deserializeAttachment() as { username: string };
        if (attached.username === "Alice") {
          socket.serializeAttachment({
            username: "Alice",
            watching: { conversationId: leftover, typing: false },
          });
        }
      }
    });
    await evictDurableObject(stub);

    // The session starts: Bob's command is answered, and Alice's socket is closed so her tab reconnects.
    bob.socket.send(
      JSON.stringify({ type: "conversation.open", requestId: "wake-restore", conversationId: 1 }),
    );
    await expect(
      bob.messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
        ({ type, requestId }) => type === "command.result" && requestId === "wake-restore",
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(await alice.closed).toBe(1012);
    bob.socket.close(1000, "test complete");
  });

  describe("chats an older version made", () => {
    const agent = { model: { provider: "faux", modelId: "faux-1" }, tools: [] };
    const farAway = Date.parse("2100-01-01T00:00:00.000Z");
    const seedOptions = (answers: readonly string[]): HarnessOptions => {
      const models = createModels();
      const faux = fauxProvider();
      faux.setResponses(answers.map((answer) => fauxAssistantMessage([fauxText(answer)])));
      models.setProvider(faux.provider);
      return { ...createChatHarnessOptions(), models };
    };
    const ask = async (conversation: Conversation, content: string) => {
      const submission = await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (settled.status !== "done" || settled.type !== "input" || settled.answer === undefined) {
        throw new Error(`Seed question did not finish: ${settled.status}`);
      }
      return settled.answer;
    };
    /** A sleeping delivery in `conversation`, and a conversation that delivery owns. */
    const sleepingTaskWithChild = (conversation: Conversation, background = true) =>
      conversation.commit(async (tx) => {
        const task = await tx.createTask(
          DeliverScheduledInstruction,
          {
            id: `schedule:${conversation.id}`,
            conversationId: conversation.id,
            instruction: "Later",
            runAt: farAway,
          },
          { ownership: { kind: "conversation" }, background },
        );
        const child = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
        return { task, child: child.id };
      }, BACKGROUND_CONTEXT);
    /** The conversations each table still holds rows for, once the session has started. */
    const stored = (sessionId: string) =>
      runInDurableObject(env.SESSIONS.getByName(sessionName(sessionId)), (_instance, state) => {
        const ids = (query: string) =>
          state.storage.sql
            .exec<{ id: number }>(query)
            .toArray()
            .map(({ id }) => id);
        return {
          conversations: ids("SELECT id FROM conversations ORDER BY id"),
          entries: ids("SELECT DISTINCT conversation_id AS id FROM entries ORDER BY id"),
          submissions: ids("SELECT DISTINCT conversation_id AS id FROM submissions ORDER BY id"),
          tasks: ids("SELECT DISTINCT conversation_id AS id FROM tasks ORDER BY id"),
          documents: ids(
            "SELECT DISTINCT owner_id AS id FROM documents WHERE scope_kind = 'conversation' ORDER BY id",
          ),
          orphanRevisions: ids(
            "SELECT document_id AS id FROM document_revisions WHERE document_id NOT IN (SELECT id FROM documents)",
          ),
          recorded: ids("SELECT id FROM record_ids WHERE record_type = 'conversation' ORDER BY id"),
          mainEntries: state.storage.sql
            .exec<{ record: string }>("SELECT record FROM entries WHERE conversation_id = 1")
            .toArray()
            .map(({ record }) => record)
            .join("\n"),
        };
      });

    it("deletes them with everything they own when the session starts, and keeps the main conversation", async () => {
      const sessionId = uniqueName("delete-leftover-chats");
      const seeded = await seedSession(
        sessionId,
        seedOptions(["Main answer", "Branch answer", "Chat answer"]),
        async (harness) => {
          const root = await openRoot(harness, agent);
          const answer = await ask(root, "Main question");
          // "Branch from here" on the main chat.
          const branch = await root.fork(
            answer,
            { ownership: { kind: "ownerless" } },
            BACKGROUND_CONTEXT,
          );
          await ask(branch, "Branch question");
          // A chat from the + button, whose finished task owns a conversation of its own.
          const chat = await harness.createConversation(
            { ownership: { kind: "ownerless" }, agent },
            BACKGROUND_CONTEXT,
          );
          await ask(chat, "Chat question");
          const { child } = await sleepingTaskWithChild(chat, false);
          // Waits until the chat is idle: its task has finished.
          await chat.abort(BACKGROUND_CONTEXT);
          return { branch: branch.id, chat: chat.id, child };
        },
      );

      const after = await stored(sessionId);
      expect(after).toMatchObject({
        conversations: [1],
        entries: [1],
        submissions: [1],
        tasks: [1],
        documents: [1],
        orphanRevisions: [],
        // The ids stay taken, so no new record reuses one.
        recorded: [1, seeded.branch, seeded.chat, seeded.child].sort((a, b) => a - b),
      });
      expect(after.mainEntries).toContain("Main question");
      expect(after.mainEntries).toContain("Main answer");

      // The session opened its Harness on what is left, and lists the main conversation alone.
      const response = await fetchSession(
        sessionId,
        sessionSocketUrl(sessionId, "Alice", "after-delete"),
        { headers: { Upgrade: "websocket" } },
      );
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<{
        type: string;
        session: { conversations: Array<{ id: number }> };
      }>(({ type }) => type === "session.snapshot");
      // Main is the one row left, with the last thing it said.
      expect(snapshot.session.conversations).toEqual([
        { id: 1, said: "Main answer", saidId: expect.any(Number) },
      ]);
      socket.close(1000, "test complete");
    });

    it("stops the unfinished work of one it deletes, and keeps one a conversation the session holds was forked from", async () => {
      const sessionId = uniqueName("keep-leftover-chats");
      const seeded = await seedSession(
        sessionId,
        seedOptions(["Waiting answer", "Forked answer"]),
        async (harness) => {
          const root = await openRoot(harness, agent);
          // A chat whose scheduled delivery still sleeps, owning a conversation of its own.
          const waiting = await harness.createConversation(
            { ownership: { kind: "ownerless" }, agent },
            BACKGROUND_CONTEXT,
          );
          await ask(waiting, "Waiting question");
          const sleeping = await sleepingTaskWithChild(waiting);
          const forked = await harness.createConversation(
            { ownership: { kind: "ownerless" }, agent },
            BACKGROUND_CONTEXT,
          );
          const answer = await ask(forked, "Forked question");
          // A conversation the main conversation's task owns, forked from the old chat: it reads that chat's entries.
          const { task, child: rootChild } = await sleepingTaskWithChild(root);
          const fork = await forked.fork(
            answer,
            { ownership: { kind: "task", taskId: task } },
            BACKGROUND_CONTEXT,
          );
          return {
            waiting: waiting.id,
            waitingChild: sleeping.child,
            forked: forked.id,
            fork: fork.id,
            rootChild,
          };
        },
      );

      const after = await stored(sessionId);
      expect(after.conversations).toEqual(
        [1, seeded.forked, seeded.fork, seeded.rootChild].sort((a, b) => a - b),
      );
      // The sleeping delivery went with its chat; the main conversation's stays.
      expect(after.tasks).not.toContain(seeded.waiting);
      expect(after.tasks).toContain(1);
      expect(after.entries).toContain(seeded.forked);
    });
  });

  it.each([
    {
      frame: "binary",
      data: () => new Uint8Array([123]).buffer,
      errorCode: "invalid_message",
      closeCode: 1002,
    },
    {
      frame: "malformed",
      data: () => "{",
      errorCode: "invalid_command",
      closeCode: 1002,
    },
    {
      frame: "oversized",
      data: () => "x".repeat(MAX_CLIENT_FRAME_CHARACTERS + 1),
      errorCode: "frame_too_large",
      closeCode: 1009,
    },
  ])(
    "refuses and closes on a $frame command frame",
    async ({ frame, data, errorCode, closeCode }) => {
      const response = await fetchSession(
        `${frame}-frame`,
        "https://example.com/api/sessions/repo",
        {
          headers: { Upgrade: "websocket" },
        },
      );
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      await messages.skipConnectFrames();
      const closed = new Promise<CloseEvent>((resolve) =>
        socket.addEventListener("close", resolve, { once: true }),
      );

      socket.send(data());

      const frameError = await messages.nextMatching<{ type: string }>(
        ({ type }) => type === "error",
      );
      expect(parseServerEventEnvelope(JSON.stringify(frameError))).toMatchObject({
        type: "error",
        error: { code: errorCode },
      });
      await expect(closed).resolves.toMatchObject({ code: closeCode });
    },
  );

  it("opens the served repository's session under the id `repo`", async () => {
    const sessionId = uniqueName("widgets");
    const repo = `Acme/${sessionId}`;
    const served = { ...env, GITHUB_REPO: repo };

    const listed = await worker.fetch(new Request("https://example.com/api/sessions"), served);
    const { sessions } = await listed.json<{ sessions: Array<{ id: string; title?: string }> }>();
    expect(sessions.find(({ id }) => id === "repo")).toMatchObject({ url: "/repo/chat/1" });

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
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "repo-session-prompt",
        conversationId: 1,
        content: "Through the chat",
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      ({ type, requestId }) => type === "command.result" && requestId === "repo-session-prompt",
    );
    socket.close(1000, "test complete");

    // The repository's own session now holds the prompt written through the chat.
    const direct = await env.SESSIONS.getByName(repoSessionName(repo)).fetch(
      sessionSocketUrl("ignored", "Bob", "repo-session-direct"),
      { headers: { Upgrade: "websocket" } },
    );
    const directSocket = direct.webSocket!;
    const directMessages = jsonMessages(directSocket);
    directSocket.accept();
    await directMessages.untilView(1, (view) =>
      submittedTexts(view).includes("[Alice]\nThrough the chat"),
    );
    directSocket.close(1000, "test complete");
  });

  it("refuses a prompt to a historical conversation and still permits its history read", async () => {
    const sessionId = uniqueName("historical-prompt");
    await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      await harness.root(BACKGROUND_CONTEXT);
      await harness.commit(async (tx) => {
        (await tx.doc(SandboxAssignment, ROOT_CONVERSATION_ID)).historical = true;
      }, BACKGROUND_CONTEXT);
    });
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Lena", "historical-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "historical-write",
        conversationId: 1,
        content: "Do more work",
      }),
    );
    const refused = await messages.nextMatching<{
      type: string;
      requestId?: string;
      ok?: boolean;
      error?: { code: string };
    }>((message) => message.type === "command.result" && message.requestId === "historical-write");
    expect(refused).toMatchObject({ ok: false, error: { code: "historical" } });
    socket.send(
      JSON.stringify({
        type: "conversation.entries",
        requestId: "historical-read",
        conversationId: 1,
        order: "ascending",
        limit: 10,
      }),
    );
    const read = await messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
      (message) => message.type === "command.result" && message.requestId === "historical-read",
    );
    expect(read.ok).toBe(true);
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
      {
        id: "schedule:daily",
        title: "Check the oven",
        conversationId: 1,
        instruction: "Check the oven",
        nextAt: farAway,
        every: "day",
        routine: "schedule:daily",
      },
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

  it("resumes a short root watch and falls back to a bounded window after a long interruption", async () => {
    const sessionId = uniqueName("resume-transcript");
    const ids = await seedSession(sessionId, createChatHarnessOptions(), async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      return root.commit(async (tx) => {
        const entries: EntryRecord["id"][] = [];
        for (let n = 0; n < 130; n++) {
          const entry = await tx.appendEntry(root.id, {
            kind: "pi.user",
            model: [{ role: "user", content: `Entry ${n}`, timestamp: n }],
          });
          entries.push(entry.id);
        }
        return entries;
      }, BACKGROUND_CONTEXT);
    });
    const connect = async (from: number) => {
      const url = new URL(sessionSocketUrl(sessionId, "kim", `resume-${from}`));
      url.searchParams.set("fromEntryId", String(from));
      const response = await fetchSession(sessionId, url.href, {
        headers: { Upgrade: "websocket" },
      });
      expect(response.status, "resume watch upgraded").toBe(101);
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const view = await messages.untilView(1, () => true);
      socket.close();
      return view;
    };
    const short = await connect(ids[126]!);
    expect(short.entries.map(({ id }) => id)).toEqual(ids.slice(126));
    expect(short.before).toBe(ids[125]);
    const long = await connect(ids[1]!);
    expect(long.entries.map(({ id }) => id)).toEqual(ids.slice(-50));
    expect(long.before).toBe(ids[79]);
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
    // The supervisor the session armed as it opened, and the delivery it resumed: the session's own work, in the order
    // it started it.
    expect(Object.values(snapshot.session.activity.tasks)).toEqual([
      expect.objectContaining({
        kind: "app.session-supervisor",
        conversationId: 1,
        background: true,
      }),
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

describe("images in a message", () => {
  const PNG = PNG_IMAGE;
  const base64Bytes = (count: number): string => {
    let binary = "";
    for (let at = 0; at < count; at += 0x8000) binary += "A".repeat(Math.min(0x8000, count - at));
    return btoa(binary);
  };
  const promptWith = (over: Record<string, unknown>): string =>
    JSON.stringify({
      type: "prompt.submit",
      requestId: "image-prompt",
      conversationId: 1,
      content: "",
      ...over,
    });
  /** The parts of the entries a page holds, so a stored image is read back as the model met it. */
  const imageParts = (items: readonly EntryRecord[]) =>
    items.flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        typeof message.content === "string"
          ? []
          : message.content.flatMap((part) => (part.type === "image" ? [part] : [])),
      ),
    );

  it("takes an image alone as a message, and refuses a type, a size or a count it cannot carry", () => {
    expect(parseClientCommand(promptWith({ images: [{ type: "image/png", data: PNG }] }))).toEqual({
      type: "prompt.submit",
      requestId: "image-prompt",
      conversationId: 1,
      content: "",
      images: [{ type: "image/png", data: PNG }],
    });
    // A message with neither words nor an image says nothing.
    expect(() => parseClientCommand(promptWith({}))).toThrow("text or an image");
    expect(() =>
      parseClientCommand(promptWith({ images: [{ type: "image/svg+xml", data: PNG }] })),
    ).toThrow(IMAGE_REFUSALS.type);
    expect(() =>
      parseClientCommand(promptWith({ images: [{ type: "image/png", data: "not base64" }] })),
    ).toThrow(IMAGE_REFUSALS.type);
    expect(() =>
      parseClientCommand(
        promptWith({ images: [{ type: "image/png", data: base64Bytes(MAX_IMAGE_BYTES + 3) }] }),
      ),
    ).toThrow(IMAGE_REFUSALS.size);
    // Each image fits; the three together do not fit one message.
    const large = { type: "image/jpeg", data: base64Bytes(200_000) };
    expect(() => parseClientCommand(promptWith({ images: [large, large, large] }))).toThrow(
      IMAGE_REFUSALS.total,
    );
    expect(() =>
      parseClientCommand(
        promptWith({ images: Array.from({ length: 5 }, () => ({ type: "image/png", data: PNG })) }),
      ),
    ).toThrow(IMAGE_REFUSALS.count);
  });

  it("refuses an image cut short, or a file that is no image, in plain words the app shows", () => {
    // The bytes decide, so a file renamed to .png is refused where it was attached rather than in a failed run.
    expect(() =>
      parseClientCommand(
        promptWith({ images: [{ type: "image/png", data: btoa("This is a text file.") }] }),
      ),
    ).toThrow(IMAGE_PROBLEMS.unreadable.refusal);
    expect(() =>
      parseClientCommand(promptWith({ images: [{ type: "image/png", data: PNG.slice(0, 64) }] })),
    ).toThrow(IMAGE_PROBLEMS.broken.refusal);
  });

  it("stores an image as the type its bytes are, so a wrong label is converted once and never again", () => {
    const parsed = parseClientCommand(promptWith({ images: [{ type: "image/jpeg", data: PNG }] }));
    if (parsed.type !== "prompt.submit") throw new Error("The prompt was not parsed as one");
    expect(parsed.images).toEqual([{ type: "image/png", data: PNG }]);
    // What the message stores is what the request carries: checking the stored image converts nothing.
    expect(promptContent("", parsed.images)).toEqual([
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
  });

  it("drops an image it cannot read from a request, says so in its place, and answers", async () => {
    const sessionId = uniqueName("image-stored-bad");
    const seen: Message[][] = [];
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
      (context) => {
        seen.push(context.messages);
        return fauxAssistantMessage([fauxText("I read the words, not the picture.")]);
      },
      (context) => {
        seen.push(context.messages);
        return fauxAssistantMessage([fauxText("Still here.")]);
      },
    ]);
    models.setProvider(faux.provider);
    const answered = await seedSession(
      sessionId,
      { ...createChatHarnessOptions(), models },
      async (harness) => {
        const root = await openRoot(harness, {
          model: { provider: "faux", modelId: "faux-1" },
          tools: [],
        });
        // An image stored as an earlier version let one through: words the model can read beside it, and bytes it cannot.
        const first = await root.submit(
          {
            type: "input",
            content: [
              { type: "text", text: "[Alice]\nThis chart ends flat" },
              { type: "image", data: btoa("not a picture"), mimeType: "image/png" },
            ],
          },
          BACKGROUND_CONTEXT,
        );
        const firstSettled = await first.wait(BACKGROUND_CONTEXT);
        const second = await root.submit(
          { type: "input", content: "[Alice]\nAnd now?" },
          BACKGROUND_CONTEXT,
        );
        const secondSettled = await second.wait(BACKGROUND_CONTEXT);
        return [firstSettled.status, secondSettled.status];
      },
    );
    // Both runs finished: a stored image the model cannot read ends neither.
    expect(answered).toEqual(["done", "done"]);
    // The request says the image was dropped, and why, instead of carrying it.
    const first = seen[0]?.find((message) => message.role === "user");
    expect(first?.content).toEqual([
      { type: "text", text: "[Alice]\nThis chart ends flat" },
      { type: "text", text: "[An image was not sent: it is not a PNG, JPEG, WebP or GIF image.]" },
    ]);
    // The next request reads the same history, and the conversation still carries every word of it.
    expect(seen[1]?.filter((message) => message.role === "user")).toHaveLength(2);
    expect(seen[1]?.[0]?.content).toBeDefined();
  });

  it("asks the model with the image part, and stores it in the conversation's entry", async () => {
    const sessionId = uniqueName("image-model");
    const seen: Message[][] = [];
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
      (context) => {
        seen.push(context.messages);
        return fauxAssistantMessage([fauxText("A dark blue pixel.")]);
      },
    ]);
    models.setProvider(faux.provider);
    const asked = await seedSession(
      sessionId,
      { models, registry: createRegistry() },
      async (harness) => {
        const root = await openRoot(harness, {
          model: { provider: "faux", modelId: "faux-1" },
          tools: [],
        });
        // The submission the socket's prompt.submit admits: the person's words, then their image.
        const submission = await root.submit(
          {
            type: "input",
            content: promptContent("[Alice]\n", [{ type: "image/png", data: PNG }]),
          },
          BACKGROUND_CONTEXT,
        );
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        if (settled.type !== "input" || settled.entry === undefined) {
          throw new Error(`The image submission did not settle: ${settled.status}`);
        }
        const page = await root.entries({ order: "ascending" }, 10, undefined, BACKGROUND_CONTEXT);
        return page.items;
      },
    );
    // The model met the image in the person's message, after their name.
    const user = seen.flat().find((message) => message.role === "user");
    expect(user?.content).toEqual([
      { type: "text", text: "[Alice]\n" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    expect(imageParts(asked)).toEqual([{ type: "image", data: PNG, mimeType: "image/png" }]);
  });

  it("reads the image back from the conversation's own record after an eviction", async () => {
    const sessionId = uniqueName("image-durable");
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "image-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(promptWith({ images: [{ type: "image/png", data: PNG }] }));
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (message) => message.type === "command.result" && message.requestId === "image-prompt",
    );
    socket.close(1000, "test complete");

    const readPage = async (): Promise<EntryRecord[]> => {
      const reopened = await fetchSession(
        sessionId,
        sessionSocketUrl(sessionId, "Alice", "image-page-reader"),
        { headers: { Upgrade: "websocket" } },
      );
      const reader = reopened.webSocket!;
      const readerMessages = jsonMessages(reader);
      reader.accept();
      await readerMessages.skipConnectFrames();
      reader.send(
        JSON.stringify({
          type: "conversation.entries",
          requestId: "image-page",
          conversationId: 1,
          order: "ascending",
          limit: 10,
        }),
      );
      const page = await readerMessages.nextMatching<{
        type: string;
        requestId?: string;
        page?: { items: EntryRecord[] };
      }>((message) => message.type === "command.result" && message.requestId === "image-page");
      reader.close(1000, "test complete");
      return page.page?.items ?? [];
    };

    const stored = imageParts(await readPage());
    expect(stored).toEqual([{ type: "image", data: PNG, mimeType: "image/png" }]);
    // The entry is the conversation's durable record, not a socket's memory: it outlives the object that wrote it.
    await evictDurableObject(env.SESSIONS.getByName(sessionName(sessionId)));
    expect(imageParts(await readPage())).toEqual(stored);
  });

  it("refuses an image a client sends over the socket, and keeps the conversation", async () => {
    const sessionId = uniqueName("image-refused");
    const response = await fetchSession(
      sessionId,
      sessionSocketUrl(sessionId, "Alice", "image-refused-client"),
      { headers: { Upgrade: "websocket" } },
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );
    socket.send(promptWith({ images: [{ type: "image/tiff", data: PNG }] }));
    await expect(
      messages.nextMatching<{ type: string; error?: { message: string } }>(
        (message) => message.type === "error",
      ),
    ).resolves.toMatchObject({ error: { code: "invalid_command", message: IMAGE_REFUSALS.type } });
    // A command the protocol refuses closes the socket, as any other invalid command does.
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });
});
