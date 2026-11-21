import { applyImmutable } from "@earendil-works/chord/delta";
import {
  CompactionEntry,
  ConversationTranscript,
  type ConversationView,
  ResetEntry,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  initialSessionState,
  sessionReducer,
  type SessionState,
} from "../src/client/session-state.ts";
import {
  parseClientCommand,
  parseServerEventEnvelope,
  formatScheduledInstruction,
} from "../src/protocol.ts";
import { PNG_IMAGE } from "./images.ts";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistant = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage,
  stopReason: "stop",
  timestamp: 2,
});

const event = (value: unknown) => parseServerEventEnvelope(JSON.stringify(value));

const user = (id: number, content: string) => ({
  id,
  conversationId: 1,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: 1 }],
});

const viewOf = (
  entries: readonly object[],
  docs: Record<string, object> = {},
  before?: number,
): ConversationView =>
  ({
    conversation: { id: 1 },
    entries,
    docs,
    ...(before === undefined ? {} : { before }),
  }) as unknown as ConversationView;

/** A client transcript that never pages: the tests below only merge views. */
const transcript = () => new ConversationTranscript(async () => ({ items: [] }));

/** Merges `view` into `client` and shows it, as the session hook does. */
const show = (
  state: SessionState,
  view: ConversationView,
  client: ConversationTranscript = transcript(),
): SessionState =>
  sessionReducer(state, { type: "view", conversationId: 1, view: client.merge(view) });

describe("session state", () => {
  it("renders original attributed person input and images instead of generated worker instructions", () => {
    const images = [{ type: "image/png", data: PNG_IMAGE }];
    const entry = {
      id: 2,
      conversationId: 1,
      kind: "app.person-input",
      data: { author: "lena", text: "Fix this error", images },
      model: [{ role: "user", content: "PRIVATE WORKER INSTRUCTIONS", timestamp: 1 }],
    };
    const state = show(initialSessionState, viewOf([entry]));
    expect(state.snapshots[1]!.entries[0]).toMatchObject({
      role: "user",
      text: "[lena]\nFix this error",
      images,
    });
  });

  it("renders a control's machine line in a work item's conversation as a quiet system line", () => {
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 2,
          conversationId: 1,
          kind: "app.work-item-note",
          data: { text: "On hold for Pedro until the design is settled.", at: 1_700_000_000_000 },
        },
        // A note without the words it says, or the instant it was written, is no note: it stays a plain entry.
        { id: 3, conversationId: 1, kind: "app.work-item-note", data: { text: "No instant" } },
      ]),
    );
    expect(state.snapshots[1]!.entries[0]).toMatchObject({
      role: "system",
      text: "On hold for Pedro until the design is settled.",
      timestamp: 1_700_000_000_000,
    });
    expect(state.snapshots[1]!.entries[1]).toMatchObject({ role: "event" });
  });

  it("renders a late join and the streamed answer from view operations", () => {
    const frame = event({
      type: "conversation.view",
      conversationId: 1,
      view: viewOf([user(2, "Hello")], {
        "pi.live": {
          run: { taskId: 5, inputs: [3], turns: 0 },
          generation: { attempt: 1, message: assistant("Hel") },
        },
        "pi.agent": { thinkingLevel: "off", tools: [] },
        "pi.usage": { models: {}, tools: {} },
      }),
    });
    if (frame.type !== "conversation.view") throw new Error("Expected a view frame");
    const client = transcript();
    let view = frame.view;
    let state = show(initialSessionState, view, client);
    expect(state.snapshots[1]).toMatchObject({
      entries: [{ role: "user", text: "Hello" }],
      live: { active: true, text: "Hel" },
      agent: { thinkingLevel: "off", tools: [] },
      usage: { models: {}, tools: {} },
    });

    const apply = (ops: unknown[]) => {
      const update = event({ type: "conversation.ops", conversationId: 1, ops });
      if (update.type !== "conversation.ops") throw new Error("Expected an operations frame");
      view = applyImmutable(view, update.ops);
      state = show(state, view, client);
    };

    apply([["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], "lo"]]);
    expect(state.snapshots[1]?.live).toEqual({ active: true, text: "Hello" });

    apply([
      [
        "p",
        ["entries"],
        1,
        0,
        [{ id: 4, conversationId: 1, kind: "pi.assistant", model: [assistant("Hello")] }],
      ],
      ["d", ["docs", "pi.live", "generation"]],
      ["d", ["docs", "pi.live", "run"]],
    ]);
    expect(state.snapshots[1]).toMatchObject({
      entries: [
        { role: "user", text: "Hello" },
        { role: "assistant", text: "Hello" },
      ],
      live: null,
    });
  });

  it("rejects malformed view operations", () => {
    expect(() =>
      event({ type: "conversation.ops", conversationId: 1, ops: [["s", [], 1]] }),
    ).toThrow();
    expect(() => event({ type: "conversation.view", conversationId: 1, view: {} })).toThrow(
      "Conversation view payload is invalid",
    );
  });

  it("labels scheduled deliveries rather than user messages", () => {
    const state = show(
      initialSessionState,
      viewOf([
        user(
          2,
          formatScheduledInstruction({ id: "schedule:2", instruction: "Look outside the window" }),
        ),
        user(
          3,
          formatScheduledInstruction({
            id: "schedule:3",
            instruction: "Check again tomorrow",
            recurrence: { cadence: { unit: "day", interval: 1 }, timezone: "Europe/Vienna" },
          }),
        ),
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "scheduled",
        text: "Look outside the window",
      }),
      expect.objectContaining({ role: "scheduled", text: "Check again tomorrow" }),
    ]);
  });

  it("labels compaction and reset entries in place and strips the summary wrapper", () => {
    const state = show(
      initialSessionState,
      viewOf([
        user(2, "Before the summary"),
        {
          id: 5,
          conversationId: 1,
          kind: "pi.compaction",
          head: 3,
          model: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nUser asked about weather.\n</summary>",
                },
              ],
              timestamp: 1,
            },
          ],
          data: { reason: "threshold" },
        },
        { id: 6, conversationId: 1, kind: "pi.reset", head: 6 },
        {
          id: 7,
          conversationId: 1,
          kind: "pi.reset",
          head: 7,
          model: [{ role: "user", content: "Continue from the handoff.", timestamp: 2 }],
        },
      ]),
    );
    // The view keeps the history; head markers sit where they were written.
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({ role: "user", text: "Before the summary" }),
      expect.objectContaining({
        role: "compaction",
        text: "User asked about weather.",
      }),
      expect.objectContaining({ role: "reset", text: "Context reset" }),
      expect.objectContaining({
        role: "reset",
        text: "Continue from the handoff.",
      }),
    ]);
  });

  it("recognizes the entry kinds pi-durable defines", () => {
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 2,
          conversationId: 1,
          kind: CompactionEntry.kind,
          head: 2,
          model: [{ role: "user", content: "<summary>\nEarlier work.\n</summary>", timestamp: 1 }],
          data: { reason: "threshold" },
        },
        { id: 3, conversationId: 1, kind: ResetEntry.kind, head: 3 },
        {
          id: 4,
          conversationId: 1,
          kind: ToolResultEntry.kind,
          model: [
            {
              role: "toolResult",
              toolCallId: "call-1",
              toolName: "get_weather",
              content: [{ type: "text", text: "Sunny" }],
              isError: false,
              timestamp: 1,
            },
          ],
          data: { diagnostics: [] },
        },
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({ role: "compaction", text: "Earlier work." }),
      expect.objectContaining({ role: "reset", text: "Context reset" }),
      expect.objectContaining({
        role: "tool",
        text: "Sunny",
        toolResult: { callId: "call-1", name: "get_weather", isError: false },
      }),
    ]);
  });

  it("omits the rendered diagnostics block from tool result text", () => {
    const diagnostics = [{ severity: "warn", code: "truncated", message: "Output truncated" }];
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 4,
          conversationId: 1,
          kind: "pi.tool-result",
          model: [
            {
              role: "toolResult",
              toolCallId: "call-1",
              toolName: "get_weather",
              content: [
                { type: "text", text: "Sunny" },
                { type: "text", text: "<harness>\n[warn] Output truncated\n</harness>" },
              ],
              details: { source: "cache" },
              isError: false,
              timestamp: 1,
            },
          ],
          data: { diagnostics },
        },
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "tool",
        text: "Sunny",
        diagnostics,
        toolResult: {
          callId: "call-1",
          name: "get_weather",
          isError: false,
          details: { source: "cache" },
        },
      }),
    ]);
  });

  it("keeps assistant tool calls structured instead of repeating them as transcript text", () => {
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 3,
          conversationId: 1,
          kind: "pi.assistant",
          model: [
            {
              ...assistant("I will check."),
              content: [
                { type: "text", text: "I will check." },
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "get_weather",
                  arguments: { location: "Vienna" },
                },
              ],
            },
          ],
        },
      ]),
    );
    expect(state.snapshots[1]?.entries).toEqual([
      expect.objectContaining({
        role: "assistant",
        text: "I will check.",
        toolCalls: [{ callId: "call-1", name: "get_weather", args: { location: "Vienna" } }],
      }),
    ]);
  });

  it("shows tool progress, compactions, the agent, and usage from the view's documents", () => {
    const state = show(
      initialSessionState,
      viewOf([], {
        "pi.live": {
          run: { taskId: 5, inputs: [3], turns: 1 },
          tools: [
            {
              callId: "call-1",
              name: "search",
              status: "running",
              taskId: 8,
              output: "searching",
              details: { matches: 2 },
              diagnostics: [{ severity: "info", message: "Using cached index" }],
            },
          ],
          compactions: [{ taskId: 9, trigger: "threshold", blocking: true, attempt: 1 }],
        },
        "pi.agent": {
          model: { provider: "openai", modelId: "gpt-test" },
          thinkingLevel: "high",
          tools: ["search"],
        },
        "pi.usage": {
          models: {
            "openai/gpt-test": { ...usage, input: 10, output: 5, totalTokens: 15 },
          },
          tools: {},
        },
      }),
    );
    expect(state.snapshots[1]).toMatchObject({
      live: { active: true, text: "" },
      tools: [
        {
          callId: "call-1",
          name: "search",
          status: "running",
          output: "searching",
          details: { matches: 2 },
          diagnostics: [{ severity: "info", message: "Using cached index" }],
        },
      ],
      compactions: [{ taskId: 9, reason: "threshold", blocking: true }],
      agent: {
        model: { provider: "openai", modelId: "gpt-test" },
        thinkingLevel: "high",
        tools: ["search"],
      },
      usage: { models: { "openai/gpt-test": { input: 10, output: 5, totalTokens: 15 } } },
    });
  });

  it("explains a run or compaction that ended without a result", () => {
    let state = show(
      initialSessionState,
      viewOf([], {
        "pi.live": {
          runFailure: { taskId: 9, inputs: [3], reason: "model_error", detail: "401 Unauthorized" },
          compactionFailure: { taskId: 10, trigger: "manual", error: "summary failed" },
        },
      }),
    );
    expect(state.snapshots[1]?.failure).toEqual({
      taskId: 9,
      kind: "Run",
      message: "The model request failed: 401 Unauthorized",
    });

    state = show(
      state,
      viewOf([], {
        "pi.live": {
          compactionFailure: { taskId: 10, trigger: "manual", error: "summary failed" },
        },
      }),
    );
    expect(state.snapshots[1]?.failure).toEqual({
      taskId: 10,
      kind: "Compaction",
      message: "summary failed",
    });

    state = show(state, viewOf([], { "pi.live": { run: { taskId: 11, inputs: [12], turns: 0 } } }));
    expect(state.snapshots[1]?.failure).toBeUndefined();
  });

  it("lists queued inputs from the inbox document, without passive writes", () => {
    const state = show(
      initialSessionState,
      viewOf([], {
        "pi.inbox": {
          items: [
            { id: 5, mode: "followUp", content: "Next question" },
            {
              id: 6,
              mode: "steer",
              content: [{ type: "text", text: "Faster" }, { type: "image" }],
            },
            { id: 7, mode: "write", content: "context only" },
          ],
        },
      }),
    );
    expect(state.snapshots[1]?.queued).toEqual([
      { submissionId: 5, mode: "followUp", text: "Next question", images: [] },
      { submissionId: 6, mode: "steer", text: "Faster\n[Image]", images: [] },
    ]);
  });

  it("reads an image a message carries, and leaves it out of the message's words", () => {
    const chart =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mOQs6kAAAFOANMiZ19PAAAAAElFTkSuQmCC";
    const state = show(
      initialSessionState,
      viewOf([
        {
          id: 2,
          conversationId: 1,
          kind: "pi.user",
          model: [
            {
              role: "user",
              content: [
                { type: "text", text: "[kim]\nWhat is this?" },
                { type: "image", data: chart, mimeType: "image/png" },
              ],
              timestamp: 1,
            },
          ],
        },
        user(3, "A chart with no words"),
      ]),
    );
    expect(state.snapshots[1]?.entries[0]).toMatchObject({
      text: "[kim]\nWhat is this?",
      images: [{ type: "image/png", data: chart }],
    });
    // An entry without one carries no images at all, so a view asks for nothing it does not draw.
    expect(state.snapshots[1]?.entries[1]).not.toHaveProperty("images");
  });

  it("offers earlier entries and missing ranges the client has not loaded", () => {
    const client = transcript();
    let state = show(
      initialSessionState,
      viewOf([user(11, "Eleven"), user(12, "Twelve")], {}, 10),
      client,
    );
    expect(state.snapshots[1]).toMatchObject({ earlier: true, gaps: [] });

    // A reconnect whose window starts past what the client holds leaves a gap between them.
    state = show(state, viewOf([user(20, "Twenty")], {}, 15), client);
    expect(state.snapshots[1]?.entries.map(({ id }) => id)).toEqual([11, 12, 20]);
    expect(state.snapshots[1]?.gaps).toEqual([{ kind: "gap", after: 12, upTo: 20 }]);
  });

  it("keeps typing presence when the view changes", () => {
    let state = sessionReducer(initialSessionState, {
      type: "event",
      event: event({ type: "presence.typing", conversationId: 1, usernames: ["Bob"] }),
    });
    state = show(state, viewOf([user(2, "Hi")]));
    expect(state.snapshots[1]?.typing).toEqual(["Bob"]);
  });

  it("does not change the selected conversation for prompt acknowledgements", () => {
    let state = sessionReducer(initialSessionState, { type: "select", conversationId: 2 });
    state = sessionReducer(state, {
      type: "event",
      event: event({
        type: "command.result",
        command: "prompt.submit",
        requestId: "prompt-1",
        ok: true,
        conversationId: 1,
        submissionId: 3,
      }),
    });
    expect(state.activeConversationId).toBe(2);
  });

  it("reads the card of a call parked at the approvals gate, and refuses a card it cannot show", () => {
    const parked = (approval: unknown) =>
      event({
        type: "session.activity",
        activity: {
          tasks: {
            "7": {
              id: 7,
              kind: "pi.tool",
              conversationId: 1,
              background: false,
              abortRequested: false,
              conversations: [],
              state: {
                status: "sleeping",
                phase: "call",
                signals: [{ signal: "app.approval", key: "decision" }],
              },
              approval,
            },
          },
        },
      });
    const card = {
      kind: "message",
      action: "post_message",
      target: "#team",
      title: "Post in #team",
      inputs: [{ label: "Channel", value: "#team" }],
      body: { field: "text", label: "Message", text: "Shipping today" },
      tool: "post_message",
      expiresAt: 1_700_000_000_000,
      offerAlways: true,
    };
    expect(parked(card)).toEqual({
      type: "session.activity",
      activity: { tasks: { "7": expect.objectContaining({ approval: card }) } },
    });
    expect(() => parked({ ...card, kind: "spend" })).toThrow(/approval is invalid/u);
    expect(() => parked({ ...card, body: { field: "text", text: "no label" } })).toThrow(
      /approval is invalid/u,
    );
  });

  it("parses a person's answer to a parked call", () => {
    const decide = (fields: object) =>
      parseClientCommand(
        JSON.stringify({ type: "approval.decide", requestId: "r1", taskId: 7, ...fields }),
      );
    expect(decide({ decision: "allow", body: "Edited" })).toEqual({
      type: "approval.decide",
      requestId: "r1",
      taskId: 7,
      decision: "allow",
      body: "Edited",
    });
    expect(decide({ decision: "always" })).toMatchObject({ decision: "always" });
    expect(() => decide({ decision: "dismissed" })).toThrow(/decision must be/u);
    expect(() => decide({ decision: "allow", body: "x".repeat(20_001) })).toThrow(/cannot exceed/u);
  });

  it("reads pi-durable 1.6.0's parked states: a signal-only sleep and a join on any", () => {
    const task = (id: number, state: unknown) => ({
      id,
      kind: "pi.tool",
      conversationId: 1,
      background: false,
      abortRequested: false,
      state,
      conversations: [],
    });
    const activity = (tasks: Record<string, unknown>) =>
      event({ type: "session.activity", activity: { tasks } });
    const parsed = activity({
      "7": task(7, {
        status: "sleeping",
        phase: "call",
        signals: [{ signal: "approval", key: "request-1" }],
      }),
      "8": task(8, { status: "sleeping", phase: "call", until: 1_700_000_000_000 }),
      "9": task(9, { status: "waiting", phase: "report", on: [7, 8], policy: "any" }),
    });
    expect(parsed).toEqual({
      type: "session.activity",
      activity: {
        tasks: {
          "7": expect.objectContaining({
            state: {
              status: "sleeping",
              phase: "call",
              signals: [{ signal: "approval", key: "request-1" }],
            },
          }),
          "8": expect.objectContaining({
            state: { status: "sleeping", phase: "call", until: 1_700_000_000_000 },
          }),
          "9": expect.objectContaining({
            state: { status: "waiting", phase: "report", on: [7, 8], policy: "any" },
          }),
        },
      },
    });
    // A sleep with neither a time nor a signal can never wake: still refused.
    expect(() => activity({ "7": task(7, { status: "sleeping", phase: "call" }) })).toThrow(
      /sleeping task state is invalid/u,
    );
  });

  it("tracks the session activity graph from snapshots and updates", () => {
    let state = sessionReducer(initialSessionState, {
      type: "event",
      event: event({
        type: "session.snapshot",
        session: {
          conversations: [{ id: 1 }],
          activity: {
            tasks: {
              "4": {
                id: 4,
                kind: "pi.generation",
                conversationId: 1,
                background: false,
                abortRequested: false,
                state: { status: "running", phase: "stream" },
                conversations: [],
              },
            },
          },
        },
      }),
    });

    expect(state.activity?.tasks["4"]).toMatchObject({
      kind: "pi.generation",
      state: { status: "running", phase: "stream" },
    });

    const sleeping = {
      id: 6,
      kind: "app.deliver-scheduled-instruction",
      conversationId: 1,
      background: true,
      abortRequested: false,
      state: { status: "sleeping", phase: "wait", until: 1_800_000_000_000 },
      conversations: [],
    };
    state = sessionReducer(state, {
      type: "event",
      event: event({ type: "session.activity", activity: { tasks: { "6": sleeping } } }),
    });
    expect(state.activity).toEqual({ tasks: { "6": sleeping } });
    expect(() =>
      event({
        type: "session.activity",
        activity: {
          tasks: { "6": { ...sleeping, state: { status: "sleeping", phase: "wait" } } },
        },
      }),
    ).toThrow("Activity sleeping task state is invalid");
    expect(
      event({
        type: "session.activity",
        activity: { tasks: { "6": { ...sleeping, blocked: "missing_task" } } },
      }),
    ).toMatchObject({ activity: { tasks: { "6": { blocked: "missing_task" } } } });
    // Pi Durable 1.5 ends tasks at the restart limit instead of parking them.
    expect(() =>
      event({
        type: "session.activity",
        activity: { tasks: { "6": { ...sleeping, blocked: "restart_limit" } } },
      }),
    ).toThrow("Activity task blocked reason is invalid");

    state = sessionReducer(state, {
      type: "event",
      event: event({ type: "session.activity", activity: { tasks: {} } }),
    });
    expect(state.activity).toEqual({ tasks: {} });

    expect(() =>
      event({
        type: "session.activity",
        activity: {
          tasks: {
            "4": {
              id: 5,
              kind: "pi.generation",
              conversationId: 1,
              background: false,
              abortRequested: false,
              state: { status: "running", phase: "stream" },
              conversations: [],
            },
          },
        },
      }),
    ).toThrow("Activity task key does not match its id");
  });

  it("keeps conversation owners in the session snapshot", () => {
    const state = sessionReducer(initialSessionState, {
      type: "event",
      event: event({
        type: "session.snapshot",
        session: { conversations: [{ id: 1 }, { id: 7, owner: { conversationId: 1 } }] },
      }),
    });
    expect(state.conversations).toEqual([{ id: 1 }, { id: 7, owner: { conversationId: 1 } }]);
    expect(() =>
      event({
        type: "session.snapshot",
        session: { conversations: [{ id: 7, owner: { conversationId: "1" } }] },
      }),
    ).toThrow("conversation.owner.conversationId must be a positive integer");
  });

  it("keeps the version the session's code runs in the session snapshot", () => {
    expect(
      event({ type: "session.snapshot", session: { conversations: [], version: "02c83867eaba" } }),
    ).toEqual({
      type: "session.snapshot",
      session: { conversations: [], version: "02c83867eaba" },
    });
  });

  it("adds a committed subagent conversation without replacing the session snapshot", () => {
    const initial = sessionReducer(initialSessionState, {
      type: "event",
      event: event({
        type: "session.snapshot",
        session: { conversations: [{ id: 1 }] },
      }),
    });
    const state = sessionReducer(initial, {
      type: "event",
      event: event({
        type: "conversation.created",
        conversation: { id: 7, owner: { conversationId: 1 } },
      }),
    });

    expect(state.conversations).toEqual([{ id: 1 }, { id: 7, owner: { conversationId: 1 } }]);
  });

  it("keeps the session's work items current", () => {
    const item = {
      id: "3",
      conversationId: 7,
      issue: 3,
      title: "Sum() subtracts",
      repo: "acme/widgets",
      status: "running",
    };
    const initial = sessionReducer(initialSessionState, {
      type: "event",
      event: event({
        type: "session.snapshot",
        session: { conversations: [{ id: 1 }], workItems: [item] },
      }),
    });
    expect(initial.workItems).toEqual([item]);

    const done = { ...item, status: "done", prUrl: "https://github.com/acme/widgets/pull/4" };
    const proposal = {
      id: "9",
      title: "Rate limit",
      plan: "Add a limiter.",
      source: { kind: "issue", issue: 9 },
    };
    const state = sessionReducer(initial, {
      type: "event",
      event: event({ type: "session.work-items", workItems: [done], proposals: [proposal] }),
    });
    expect(state.workItems).toEqual([done]);
    expect(state.proposals).toEqual([proposal]);

    // A person's hold says who asked to wait and what lifts it; one without either is refused.
    const held = { ...done, holds: [{ by: "ada", until: "the product design is settled" }] };
    expect(
      sessionReducer(state, {
        type: "event",
        event: event({ type: "session.work-items", workItems: [held], proposals: [] }),
      }).workItems,
    ).toEqual([held]);
    expect(() =>
      event({
        type: "session.work-items",
        workItems: [{ ...item, holds: [{ by: "ada" }] }],
        proposals: [],
      }),
    ).toThrow("Work item is invalid");

    expect(() =>
      event({
        type: "session.work-items",
        workItems: [{ ...item, status: "paused" }],
        proposals: [],
      }),
    ).toThrow("Work item is invalid");
    // A proposal is not a work item: the old status is refused, and a proposal says where it came from.
    expect(() =>
      event({
        type: "session.work-items",
        workItems: [{ ...item, status: "proposed" }],
        proposals: [],
      }),
    ).toThrow("Work item is invalid");
    expect(() =>
      event({
        type: "session.work-items",
        workItems: [],
        proposals: [{ ...proposal, source: { kind: "email" } }],
      }),
    ).toThrow("Proposal source is invalid");
  });

  it("rejects command results without a valid command discriminator", () => {
    expect(() =>
      event({
        type: "command.result",
        requestId: "prompt-1",
        ok: true,
        conversationId: 1,
      }),
    ).toThrow("Command result command is invalid");
  });

  it("tracks typing presence per conversation", () => {
    let state = sessionReducer(initialSessionState, {
      type: "event",
      event: event({
        type: "presence.typing",
        conversationId: 2,
        usernames: ["Anne", "John"],
      }),
    });
    expect(state.snapshots[2]?.typing).toEqual(["Anne", "John"]);

    state = sessionReducer(state, {
      type: "event",
      event: event({ type: "presence.typing", conversationId: 2, usernames: [] }),
    });
    expect(state.snapshots[2]?.typing).toEqual([]);
  });

  it("validates entry pages in command results", () => {
    const reply = {
      type: "command.result",
      command: "conversation.entries",
      requestId: "page-1",
      ok: true,
    };
    expect(
      event({ ...reply, conversationId: 1, page: { items: [user(2, "Hi")], next: { id: 1 } } }),
    ).toMatchObject({
      page: { items: [{ id: 2 }], next: { id: 1 } },
    });
    expect(event({ ...reply, page: { items: [] } })).toMatchObject({ page: { items: [] } });
    expect(() => event({ ...reply, page: { items: "nope" } })).toThrow("Entries page is invalid");
    expect(() => event(reply)).toThrow("Entries page is invalid");
  });

  it("requires search matches rather than mistaking a malformed reply for no hits", () => {
    const reply = {
      type: "command.result",
      command: "session.search",
      requestId: "search-1",
      ok: true,
    };
    expect(event({ ...reply, matches: [] })).toMatchObject({ matches: [] });
    expect(() => event(reply)).toThrow("Search matches are invalid");
  });
});
