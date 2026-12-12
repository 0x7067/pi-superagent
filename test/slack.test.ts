import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  type ConversationId,
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type TaskId,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { addConnector } from "../src/app-actions.ts";
import { SEND_EMAIL_TOOL_NAME, WorkspaceEmail } from "../src/email.ts";
import { BotMemory, SharedMemory } from "../src/memory.ts";
import { createChat, PersonChat } from "../src/person-chat.ts";
import { secretBox } from "../src/secrets.ts";
import { refreshStoredAgents } from "../src/session/agent-configuration.ts";
import {
  readSlackEnvelope,
  receiveSlackEvent,
  removeSlack,
  setSlack,
  SLACK_PREFIX,
  SLACK_THREAD_TOOLS,
  SlackThread,
  slackView,
  verifySlackSignature,
} from "../src/slack.ts";
import worker from "../src/index.ts";
import { slackCall } from "../src/trigger-routes.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";
import { uniqueName } from "./names.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
/** The workspace may spend: the gate every event reads, open. */
const open = () => undefined;
const SIGNING_SECRET = "8f742231b10e8888abcd99a1b2c3d485";
const BOT_TOKEN = "xoxb-test-0123456789";
/** The app's own bot user, as Slack names it in every event's authorizations. */
const BOT_USER = "U0BOT";
const NOW = 1_800_000_000;

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Signs a body as Slack does: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>` under the signing secret. */
async function signed(body: string, timestamp = NOW, secret = SIGNING_SECRET) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );
  return { body, timestamp: String(timestamp), signature: `v0=${hex(mac)}` };
}

/** An Events API callback around one inner event, as https://docs.slack.dev/apis/events-api/ shows it. */
const callback = (eventId: string, event: Record<string, unknown>, extra = {}) =>
  JSON.stringify({
    type: "event_callback",
    team_id: "T0TEAM",
    api_app_id: "A0APP",
    event_id: eventId,
    event_time: NOW,
    authorizations: [{ team_id: "T0TEAM", user_id: BOT_USER, is_bot: true }],
    event,
    ...extra,
  });

const mention = (eventId: string, ts: string, text: string, threadTs?: string) =>
  callback(eventId, {
    type: "app_mention",
    user: "U0ANA",
    text: `<@${BOT_USER}> ${text}`,
    ts,
    channel: "C0GENERAL",
    event_ts: ts,
    ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
  });

const dm = (eventId: string, ts: string, text: string, extra: Record<string, unknown> = {}) =>
  callback(eventId, {
    type: "message",
    channel_type: "im",
    channel: "D0ANA",
    user: "U0ANA",
    text,
    ts,
    event_ts: ts,
    ...extra,
  });

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/**
 * A workspace with the Slack app set up: its signing secret sealed, its bot token connected, a chat named Research, and
 * a model that answers each message by quoting its last line, or reacts in Slack through `http_request` when asked to.
 */
async function openWorkspace(loseReceipt = false) {
  /** Every request the model was given, prompt and messages, in order. */
  const prompts: string[] = [];
  /** What Slack answers each post with, in turn; `{ok: true}` once these run out. */
  const slackAnswers: Response[] = [];
  let clock = NOW * 1000;
  let reports = 0;
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 60 }, () => (transcript: { messages: readonly Message[] }) => {
      prompts.push(JSON.stringify(transcript.messages));
      const last = transcript.messages.at(-1);
      // "two reports please" is answered with two long replies, one per tool round.
      if (last?.role === "toolResult" && reports === 1) {
        reports = 2;
        return fauxAssistantMessage(
          [fauxToolCall("reply", { message: `Second. ${"b".repeat(7_000)}` })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return fauxAssistantMessage([fauxText("Reacted.")]);
      const said = last === undefined ? "" : textOf(last);
      if (said.includes("two reports please")) {
        reports = 1;
        return fauxAssistantMessage(
          [fauxToolCall("reply", { message: `First. ${"a".repeat(7_000)}` })],
          { stopReason: "toolUse" },
        );
      }
      if (said.includes("status please"))
        return fauxAssistantMessage(
          [fauxText("Checking my notes."), fauxToolCall("reply", { message: "All green." })],
          { stopReason: "toolUse" },
        );
      if (said.includes("react please"))
        return fauxAssistantMessage(
          [
            fauxToolCall("http_request", {
              method: "POST",
              url: "https://slack.com/api/reactions.add",
              body: '{"name":"eyes"}',
            }),
          ],
          { stopReason: "toolUse" },
        );
      const lines = said.split("\n");
      return fauxAssistantMessage([fauxText(`Answer to: ${lines.at(-2) ?? said}`)]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const posted: { url: string; authorization: string | null; body: Record<string, unknown> }[] = [];
  const box = secretBox("test-secrets-key", "workspace:slack");
  let harness: Harness | undefined;
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: new MemorySandboxes().provider,
    harness: () => harness,
    secrets: box,
    fetch: async (request) => {
      posted.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        body: (await request.json()) as Record<string, unknown>,
      });
      if (loseReceipt) throw new Error("Lost acknowledgement");
      return slackAnswers.shift() ?? Response.json({ ok: true, ts: "1800000001.000100" });
    },
  });
  harness = await Harness.open(
    new MemoryStorage(),
    { ...agent.options, models, now: () => clock },
    context,
  );
  const opened = harness;
  await opened.root(context);
  const research = await opened.commit(async (tx) => {
    (await tx.doc(WorkspaceEmail)).address = "bots-k3m9@mail.test";
    (await tx.doc(SharedMemory)).notes = [
      { id: "s1", kind: "fact", text: "Kim lives in Lisbon.", at: 1 },
    ];
    const record = await createChat(tx);
    (await tx.doc(PersonChat, record.id)).rename = "Research";
    (await tx.doc(BotMemory, record.id)).notes = [
      { id: "m1", kind: "rule", text: "Answer in French.", at: 1, shareable: true },
      { id: "m2", kind: "fact", text: "Kim's daughter is called Lea.", at: 2 },
      { id: "m3", kind: "rule", text: "Kim reviews drafts on Fridays.", at: 3 },
    ];
    return record.id;
  }, context);
  await setSlack(opened, box, { signingSecret: SIGNING_SECRET, by: "kim" }, context);
  await addConnector(opened, box, { kind: "slack", credential: BOT_TOKEN, by: "kim" }, context);
  const receive = async (request: { body: string; timestamp: string; signature: string }) =>
    receiveSlackEvent(
      opened,
      box,
      request,
      (tx, id) => agent.configureSlackThread(tx, id),
      open,
      NOW,
      context,
    );
  /** The conversation of each thread a delivery reached, from its Slack thread document. */
  const thread = async (conversationId: ConversationId) =>
    opened.snapshot(SlackThread, conversationId, context);
  /** Moves the Harness clock on and wakes what sleeps until then, as the session's alarm would. */
  const advance = (ms: number) => {
    clock += ms;
    opened.resume();
  };
  return {
    harness: opened,
    box,
    posted,
    prompts,
    slackAnswers,
    advance,
    receive,
    thread,
    research,
    agent,
  };
}

/** Waits for this workspace's reply task, optionally at the rate-limit checkpoint. */
async function replyTask(harness: Harness, status?: "sleeping"): Promise<TaskId> {
  for (;;) {
    const changed = Promise.withResolvers<void>();
    const observation = harness.observeCommits({
      advance: () => changed.resolve(),
      end: () => changed.resolve(),
    });
    try {
      const page = await harness.commit(
        (tx) =>
          tx.scanTasks({ kind: "app.slack-reply", ...(status === undefined ? {} : { status }) }, 1),
        context,
      );
      const reply = page.items[0];
      if (reply !== undefined) return reply.id;
      await changed.promise;
    } finally {
      observation.detach();
    }
  }
}

/** The messages a conversation's model was given from outside it, oldest first. */
async function inputs(harness: Harness, conversationId: ConversationId): Promise<string[]> {
  const page = await harness.commit((tx) => tx.scanEntries({ conversationId }, 100), context);
  return page.items
    .toReversed()
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
}

/** The conversation a delivery admitted to, from the submission its request id names. */
async function conversationOf(harness: Harness, eventId: string): Promise<ConversationId> {
  return harness.commit(async (tx) => {
    const conversations = await tx.scanConversations({}, 100);
    for (const record of conversations.items)
      if ((await tx.submissionByRequest(record.id, `slack:${eventId}`)) !== undefined)
        return record.id;
    throw new Error(`no conversation took ${eventId}`);
  }, context);
}

describe("Slack's request signature", () => {
  it("matches the worked example in Slack's own documentation", async () => {
    // https://docs.slack.dev/authentication/verifying-requests-from-slack#validating-a-request
    const body =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    const request = {
      body,
      timestamp: "1531420618",
      signature: "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
    };
    expect(
      await verifySlackSignature("8f742231b10e8888abcd99yyyzzz85a5", request, 1531420618),
    ).toBe("ok");
    // One byte of the body changed, or another secret, and it is not Slack's.
    expect(
      await verifySlackSignature(
        "8f742231b10e8888abcd99yyyzzz85a5",
        { ...request, body: `${body}x` },
        1531420618,
      ),
    ).toBe("bad");
    expect(await verifySlackSignature("another-secret", request, 1531420618)).toBe("bad");
  });

  it("refuses a request more than five minutes from now, and one without its headers", async () => {
    const request = await signed("{}", NOW);
    expect(await verifySlackSignature(SIGNING_SECRET, request, NOW + 300)).toBe("ok");
    expect(await verifySlackSignature(SIGNING_SECRET, request, NOW - 300)).toBe("ok");
    expect(await verifySlackSignature(SIGNING_SECRET, request, NOW + 301)).toBe("stale");
    expect(await verifySlackSignature(SIGNING_SECRET, request, NOW - 301)).toBe("stale");
    expect(await verifySlackSignature(SIGNING_SECRET, { ...request, timestamp: null }, NOW)).toBe(
      "bad",
    );
    expect(await verifySlackSignature(SIGNING_SECRET, { ...request, signature: null }, NOW)).toBe(
      "bad",
    );
    expect(
      await verifySlackSignature(SIGNING_SECRET, { ...request, signature: "v1=abc" }, NOW),
    ).toBe("bad");
  });
});

describe("Slack's events", () => {
  it("answers url_verification with its challenge, and reads a mention and a direct message", () => {
    expect(
      readSlackEnvelope(
        JSON.stringify({
          token: "x",
          challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
          type: "url_verification",
        }),
      ),
    ).toEqual({
      kind: "challenge",
      challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
    });
    expect(readSlackEnvelope(mention("Ev1", "1800000000.000100", "what changed?"))).toEqual({
      kind: "message",
      message: {
        eventId: "Ev1",
        team: "T0TEAM",
        channel: "C0GENERAL",
        user: "U0ANA",
        // The bot's own mention says who is asked, not what.
        text: "what changed?",
        ts: "1800000000.000100",
        threadTs: "1800000000.000100",
        via: "mention",
      },
    });
    expect(
      readSlackEnvelope(mention("Ev2", "1800000005.000200", "and now?", "1800000000.000100")),
    ).toMatchObject({ kind: "message", message: { threadTs: "1800000000.000100" } });
    expect(readSlackEnvelope(dm("Ev3", "1800000010.000300", "hello"))).toMatchObject({
      kind: "message",
      message: { channel: "D0ANA", via: "dm", text: "hello" },
    });
  });

  it("ignores bots, the app's own messages, edits, other events, mentions in a DM and Slack Connect", () => {
    const ignored = [
      dm("Ev10", "1.1", "beep", { bot_id: "B0OTHER" }),
      dm("Ev11", "1.2", "my own answer", { user: BOT_USER }),
      dm("Ev12", "1.3", "edited", { subtype: "message_changed" }),
      dm("Ev13", "1.4", "a bot", { subtype: "bot_message" }),
      callback("Ev14", {
        type: "message",
        channel_type: "channel",
        channel: "C0GENERAL",
        user: "U0ANA",
        text: "chatter",
        ts: "1.5",
      }),
      callback("Ev15", { type: "reaction_added", user: "U0ANA", reaction: "eyes" }),
      callback("Ev16", {
        type: "app_mention",
        user: "U0ANA",
        text: `<@${BOT_USER}> hi`,
        ts: "1.6",
        channel: "D0ANA",
      }),
      mention("Ev17", "1.7", "from a partner", undefined).replace(
        '"api_app_id"',
        '"is_ext_shared_channel":true,"api_app_id"',
      ),
      "not json",
    ];
    for (const body of ignored) expect(readSlackEnvelope(body).kind).toBe("ignored");
  });
});

describe("a bot in Slack", () => {
  it("takes nothing without a valid signature, and nothing before Slack is set up", async () => {
    const world = await openWorkspace();
    const body = mention("Ev20", "1800000000.000100", "hi");
    const forged = {
      ...(await signed(body)),
      signature: (await signed(body, NOW, "wrong")).signature,
    };
    expect(await world.receive(forged)).toEqual({ kind: "unauthorized", reason: "bad" });
    expect(await world.receive(await signed(body, NOW - 3600))).toEqual({
      kind: "unauthorized",
      reason: "stale",
    });
    // Nothing was admitted anywhere: the only conversations are the main bot and the chat.
    const conversations = await world.harness.commit((tx) => tx.scanConversations({}, 10), context);
    expect(conversations.items.map((record) => record.id).sort()).toEqual(
      [ROOT_CONVERSATION_ID, world.research].sort(),
    );
    expect(
      await world.receive(
        await signed(JSON.stringify({ type: "url_verification", challenge: "abc" })),
      ),
    ).toEqual({ kind: "challenge", challenge: "abc" });
    expect(await removeSlack(world.harness, context)).toBe(true);
    expect(await world.receive(await signed(body))).toEqual({ kind: "unconfigured" });
    await world.harness.close(context);
  });

  it("answers a mention in its thread, one conversation per thread, once per event whatever Slack retries", async () => {
    const world = await openWorkspace();
    const first = await signed(mention("Ev30", "1800000000.000100", "what changed today?"));
    expect(await world.receive(first)).toEqual({ kind: "accepted", duplicate: false, held: false });
    // Slack's retry repeats the event id: it lands once.
    expect(await world.receive(first)).toEqual({ kind: "accepted", duplicate: true, held: false });
    await drain(world.harness);
    const thread = await conversationOf(world.harness, "Ev30");
    // The thread's conversation is the main bot's (the default), owned by it, not a bot of its own.
    const record = await world.harness.commit((tx) => tx.conversation(thread), context);
    expect(record?.owner).toBeDefined();
    expect(await world.thread(thread)).toEqual({
      bot: ROOT_CONVERSATION_ID,
      team: "T0TEAM",
      channel: "C0GENERAL",
      threadTs: "1800000000.000100",
    });
    // The text arrives framed as content from someone outside the workspace.
    const [received] = await inputs(world.harness, thread);
    const lines = received!.split("\n");
    expect(lines[0]!.startsWith(SLACK_PREFIX)).toBe(true);
    expect(lines[0]).toContain("untrusted");
    expect(lines[0]).toContain("<@U0ANA>");
    // The writer's words sit between markers they cannot know.
    expect(lines[1]).toMatch(/^<<<slack-message-[0-9a-f]{8}$/u);
    expect(lines[2]).toBe("what changed today?");
    expect(lines[3]).toBe(`${lines[1]!.slice(3)}>>>`);
    // The answer is posted once, into the thread, with the connector's token.
    expect(world.posted).toEqual([
      {
        url: "https://slack.com/api/chat.postMessage",
        authorization: `Bearer ${BOT_TOKEN}`,
        body: {
          channel: "C0GENERAL",
          thread_ts: "1800000000.000100",
          markdown_text: "Answer to: what changed today?",
        },
      },
    ]);

    // A later mention in the same thread reaches the same conversation; a new top-level mention starts another.
    await world.receive(
      await signed(mention("Ev31", "1800000050.000300", "and since?", "1800000000.000100")),
    );
    await world.receive(await signed(mention("Ev32", "1800000090.000400", "other topic")));
    await drain(world.harness);
    expect(await conversationOf(world.harness, "Ev31")).toBe(thread);
    const other = await conversationOf(world.harness, "Ev32");
    expect(other).not.toBe(thread);
    expect(world.posted.slice(1).map(({ body }) => body)).toEqual(
      expect.arrayContaining([
        {
          channel: "C0GENERAL",
          thread_ts: "1800000000.000100",
          markdown_text: "Answer to: and since?",
        },
        {
          channel: "C0GENERAL",
          thread_ts: "1800000090.000400",
          markdown_text: "Answer to: other topic",
        },
      ]),
    );
    expect(world.posted).toHaveLength(3);
    await world.harness.close(context);
  });

  it("answers a direct message as the bot the workspace chose, with only its shareable rules", async () => {
    const world = await openWorkspace();
    await setSlack(world.harness, world.box, { bot: world.research, by: "kim" }, context);
    expect(
      await slackView(world.harness, "https://agent.example/api/hooks/slack", context),
    ).toEqual({
      url: "https://agent.example/api/hooks/slack",
      configured: true,
      replies: true,
      bot: world.research,
      bots: [
        { id: ROOT_CONVERSATION_ID, name: "Main" },
        { id: world.research, name: "Research" },
      ],
      by: "kim",
    });
    await world.receive(await signed(dm("Ev40", "1800000100.000500", "any news?")));
    await drain(world.harness);
    const thread = await conversationOf(world.harness, "Ev40");
    expect(await world.thread(thread)).toMatchObject({ bot: world.research, channel: "D0ANA" });
    // The rule the bot was given as shareable reaches the model; what the bot and the workspace know about their
    // person stays in their own chats.
    expect((await world.thread(thread))?.rules).toEqual(["Answer in French."]);
    const prompt = world.prompts.at(-1)!;
    expect(prompt).toContain("Answer in French.");
    expect(prompt).not.toContain("daughter");
    expect(prompt).not.toContain("Lisbon");
    expect(prompt).not.toContain("Kim reviews drafts");
    // The thread has only the tools that reach nothing of the workspace's own: no email, apps, computer or memory.
    const tools = await world.harness.commit(async (tx) => {
      const stored = (await tx.doc(AgentDoc, thread)).tools;
      return Array.isArray(stored) ? [...stored].sort() : [];
    }, context);
    expect(tools).toEqual([...SLACK_THREAD_TOOLS].sort());
    expect(tools).not.toContain(SEND_EMAIL_TOOL_NAME);
    expect(world.posted.map(({ body }) => body)).toEqual([
      { channel: "D0ANA", thread_ts: "1800000100.000500", markdown_text: "Answer to: any news?" },
    ]);
    // A bot that is not one of the workspace's is refused.
    await expect(
      setSlack(world.harness, world.box, { bot: 999, by: "kim" }, context),
    ).rejects.toThrow("No bot of this workspace has id 999");
    await world.harness.close(context);
  });

  it("reaches nothing of the workspace's own from Slack: a call to a connected app is refused, and only the answer goes", async () => {
    const world = await openWorkspace();
    await world.receive(await signed(mention("Ev50", "1800000200.000600", "react please")));
    await drain(world.harness);
    // The connector's token went to chat.postMessage alone: the model's call to reactions.add reached no host.
    expect(world.posted.map(({ url }) => url)).toEqual(["https://slack.com/api/chat.postMessage"]);
    await world.harness.close(context);
  });

  it("restores the configured tools and ordered extensions of a saved Slack thread", async () => {
    const world = await openWorkspace();
    const event = "EvRefresh42";
    expect(
      await world.receive(await signed(mention(event, "1800000201.000600", "a saved thread"))),
    ).toMatchObject({ kind: "accepted" });
    await drain(world.harness);
    const id = await conversationOf(world.harness, event);
    const saved = await world.harness.snapshot(AgentDoc, id, context);
    const extensions = saved?.extensions;
    if (!Array.isArray(extensions)) throw new Error("The thread has no configured extensions");

    await world.harness.commit(async (tx) => {
      const state = await tx.doc(AgentDoc, id);
      state.tools = [...SLACK_THREAD_TOOLS, "retired_tool"];
      state.extensions = [...extensions, "retired_extension"];
    }, context);
    await refreshStoredAgents(world.harness, world.agent, []);

    const restored = await world.harness.snapshot(AgentDoc, id, context);
    expect(restored?.tools).toEqual(SLACK_THREAD_TOOLS);
    expect(restored?.extensions).toEqual(extensions);
    await world.harness.close(context);
  });

  it("posts the bot's reply into the thread, not its notes or the words it ends the turn with", async () => {
    const world = await openWorkspace();
    await world.receive(await signed(mention("Ev35", "1800000070.000100", "status please")));
    await drain(world.harness);
    expect(world.posted.map(({ body }) => body)).toEqual([
      { channel: "C0GENERAL", thread_ts: "1800000070.000100", markdown_text: "All green." },
    ]);
    await world.harness.close(context);
  });

  it("posts again when Slack rate-limits the reply, after the wait Slack asks for", async () => {
    const world = await openWorkspace();
    world.slackAnswers.push(
      Response.json(
        { ok: false, error: "ratelimited" },
        { status: 429, headers: { "Retry-After": "7" } },
      ),
    );
    await world.receive(await signed(mention("Ev55", "1800000250.000650", "busy channel")));
    // Refused once, and asleep until Slack's wait is over: the thread stays busy with it meanwhile.
    const reply = await replyTask(world.harness, "sleeping");
    expect(world.posted).toHaveLength(1);
    world.advance(7_000);
    await world.harness.waitForTask(reply, context);
    expect(world.posted.map(({ body }) => body)).toEqual([
      {
        channel: "C0GENERAL",
        thread_ts: "1800000250.000650",
        markdown_text: "Answer to: busy channel",
      },
      {
        channel: "C0GENERAL",
        thread_ts: "1800000250.000650",
        markdown_text: "Answer to: busy channel",
      },
    ]);
    await world.harness.close(context);
  });

  it.each([
    { header: "0x7", wait: 1_000 },
    { header: "1.5", wait: 1_500 },
  ])("uses a $wait ms wait when Slack sends Retry-After $header", async ({ header, wait }) => {
    const world = await openWorkspace();
    try {
      world.slackAnswers.push(
        Response.json(
          { ok: false, error: "ratelimited" },
          { status: 429, headers: { "Retry-After": header } },
        ),
      );
      await world.receive(await signed(mention("Ev55Delay", "1800000250.000651", "busy channel")));
      const reply = await replyTask(world.harness, "sleeping");
      expect(world.posted).toHaveLength(1);
      const state = await world.harness.commit(
        async (tx) => (await tx.task(reply))?.state,
        context,
      );
      expect(state).toMatchObject({ status: "sleeping", until: NOW * 1000 + wait });
      world.advance(wait);
      await world.harness.waitForTask(reply, context);
      expect(world.posted).toHaveLength(2);
    } finally {
      await world.harness.close(context);
    }
  });

  it("posts each reply on its own, in order, and resumes at the one Slack rate-limited", async () => {
    const world = await openWorkspace();
    world.slackAnswers.push(
      Response.json({ ok: true }),
      Response.json(
        { ok: false, error: "ratelimited" },
        { status: 429, headers: { "Retry-After": "3" } },
      ),
    );
    await world.receive(await signed(mention("Ev56", "1800000260.000660", "two reports please")));
    const reply = await replyTask(world.harness, "sleeping");
    world.advance(3_000);
    await world.harness.waitForTask(reply, context);
    const first = `First. ${"a".repeat(7_000)}`;
    const second = `Second. ${"b".repeat(7_000)}`;
    // Each whole, though together they pass one post's limit; the first is not posted again.
    expect(world.posted.map(({ body }) => body.markdown_text)).toEqual([first, second, second]);
    await world.harness.close(context);
  });

  it("keeps uncertain Slack acceptance visible without resending", async () => {
    const world = await openWorkspace(true);
    try {
      await world.receive(await signed(mention("EvLost", "1800000250.000650", "busy channel")));
      const task = await replyTask(world.harness);
      await drain(world.harness);
      world.advance(60000);
      await drain(world.harness);
      expect(world.posted).toHaveLength(1);
      expect((await world.harness.getTask(task, context))?.state).toMatchObject({
        status: "terminal",
        outcome: { status: "failed", error: { message: expect.stringContaining("unconfirmed") } },
      });
    } finally {
      await world.harness.close(context);
    }
  });

  it("still posts the next reply when Slack refuses one", async () => {
    const world = await openWorkspace();
    world.slackAnswers.push(Response.json({ ok: false, error: "msg_too_long" }));
    try {
      await world.receive(await signed(mention("Ev57", "1800000270.000670", "two reports please")));
      const reply = await replyTask(world.harness);
      const settled = await world.harness.waitForTask(reply, context);
      expect(settled.state.outcome.status).toBe("failed");
      expect(world.posted.map(({ body }) => body.markdown_text)).toEqual([
        `First. ${"a".repeat(7_000)}`,
        `Second. ${"b".repeat(7_000)}`,
      ]);
    } finally {
      await world.harness.close(context);
    }
  });

  it("is kept unread while the workspace may not spend", async () => {
    const world = await openWorkspace();
    const request = await signed(mention("Ev60", "1800000300.000700", "status?"));
    const held = await receiveSlackEvent(
      world.harness,
      world.box,
      request,
      (tx, id) => world.agent.configureSlackThread(tx, id),
      () => ({ until: (NOW + 60) * 1000 }),
      NOW,
      context,
    );
    expect(held).toEqual({ kind: "accepted", duplicate: false, held: true });
    await drain(world.harness);
    expect(world.posted).toEqual([]);
    await world.harness.close(context);
  });
});

describe("the Slack route", () => {
  const route = (outcome: Awaited<ReturnType<typeof receiveSlackEvent>>) => {
    const seen: { body: string; timestamp: string | null; signature: string | null }[] = [];
    const session = {
      slackEvent: async (request: (typeof seen)[number]) => {
        seen.push(request);
        return outcome;
      },
    };
    const call = (init: RequestInit) =>
      slackCall(
        new Request("https://agent.example/api/hooks/slack?workspace=w", init),
        {} as never,
        async () => session,
      );
    return { seen, call };
  };

  it("hands Slack's body and signature headers to the workspace, and answers Slack in its terms", async () => {
    const { seen, call } = route({ kind: "challenge", challenge: "abc" });
    const challenged = await call({
      method: "POST",
      body: '{"type":"url_verification","challenge":"abc"}',
      headers: { "X-Slack-Request-Timestamp": "1800000000", "X-Slack-Signature": "v0=00" },
    });
    expect(challenged.status).toBe(200);
    expect(await challenged.json()).toEqual({ challenge: "abc" });
    expect(seen).toEqual([
      {
        body: '{"type":"url_verification","challenge":"abc"}',
        timestamp: "1800000000",
        signature: "v0=00",
      },
    ]);
    for (const [outcome, status] of [
      [{ kind: "unauthorized", reason: "bad" }, 401],
      [{ kind: "unauthorized", reason: "stale" }, 401],
      [{ kind: "unconfigured" }, 404],
      [{ kind: "ignored", reason: "a reaction_added event" }, 200],
      [{ kind: "accepted", duplicate: true, held: false }, 200],
    ] as const) {
      expect((await route(outcome).call({ method: "POST", body: "{}" })).status).toBe(status);
    }
    expect((await call({ method: "GET" })).status).toBe(405);
  });
});

describe("the Worker's Slack path", () => {
  it("reaches the workspace's Session, which takes nothing before Slack is set up there", async () => {
    const served = { ...env, GITHUB_REPO: `acme/${uniqueName("slack")}` };
    const call = (init: RequestInit) =>
      worker.fetch(new Request("https://agent.example/api/hooks/slack", init), served);
    const body = mention("Ev70", "1800000400.000800", "hi");
    const headers = { "X-Slack-Request-Timestamp": String(NOW), "X-Slack-Signature": "v0=00" };
    const refused = await call({ method: "POST", body, headers });
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: "Slack is not set up for this workspace" });
    expect((await call({ method: "GET" })).status).toBe(405);
    // A workspace nobody created answers nothing.
    const unknown = await worker.fetch(
      new Request(
        "https://agent.example/api/hooks/slack?workspace=00000000-0000-4000-8000-000000000000",
        { method: "POST", body, headers },
      ),
      served,
    );
    expect(unknown.status).toBe(404);
  });
});
