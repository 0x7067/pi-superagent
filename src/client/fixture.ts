// A session made of fixed data, for looking at every state of the session workspace without a Worker,
// a model or GitHub. `pnpm dev` serves it at /fixture; `?state=offline` shows the connection and error states.
import { useState } from "react";
import type { TaskGraph } from "@earendil-works/pi-durable";
import type { ConversationSummary, Participant, WorkItemSummary } from "../protocol.ts";
import type { ConversationSnapshot, TranscriptEntry } from "./session-state.ts";
import type { PiSession } from "./usePiSession.ts";

const REPO = "example-org/example-repo";
const AT = Date.UTC(2026, 10, 12, 9, 30);
const minutes = (count: number): number => AT + count * 60_000;

const conversations: readonly ConversationSummary[] = [
  { id: 1 },
  { id: 2 },
  { id: 3 },
  { id: 4 },
  { id: 5 },
  { id: 6 },
  { id: 7 },
  { id: 8, owner: { conversationId: 1 } },
  { id: 9, parent: { conversationId: 1, at: 2 } },
];

const workItems: readonly WorkItemSummary[] = [
  {
    id: "41",
    conversationId: 2,
    issue: 41,
    title: "Retry the webhook when GitHub answers 502",
    repo: REPO,
    status: "needs-human",
    prUrl: `https://github.com/${REPO}/pull/44`,
  },
  {
    id: "38",
    conversationId: 3,
    issue: 38,
    title: "Trim the session list",
    repo: REPO,
    status: "running",
  },
  {
    id: "35",
    conversationId: 4,
    issue: 35,
    title: "Name the person on the pull request",
    repo: REPO,
    status: "done",
    prUrl: `https://github.com/${REPO}/pull/37`,
  },
  {
    id: "29",
    conversationId: 5,
    issue: 29,
    title: "Mask the token in tool output",
    repo: REPO,
    status: "failed",
  },
  {
    id: "c1",
    conversationId: 6,
    title: "Document the Linux sandbox",
    repo: REPO,
    status: "queued",
  },
  {
    id: "22",
    conversationId: 7,
    issue: 22,
    title: "Drop the unused search index",
    repo: REPO,
    status: "closed",
  },
  {
    id: "47",
    conversationId: 1,
    issue: 47,
    title: "Typo in the deploy section of the README",
    repo: REPO,
    status: "proposed",
    plan: "Correct the command in README.md and open one pull request.",
  },
  {
    id: "48",
    conversationId: 1,
    issue: 48,
    title: "The guard lets `curl | bash` through",
    repo: REPO,
    status: "proposed",
    plan: "Add the pattern to the denylist in src/guard.ts with a test.",
  },
];

const entry = (
  conversationId: number,
  id: number,
  role: TranscriptEntry["role"],
  text: string,
  more: Partial<TranscriptEntry> = {},
): TranscriptEntry => ({
  id,
  conversationId,
  kind: role,
  role,
  text,
  timestamp: minutes(id),
  canFork: role === "user" || role === "assistant",
  ...more,
});

const agent = {
  model: { provider: "openrouter", modelId: "example/model" },
  thinkingLevel: "high",
  tools: ["read", "write", "edit", "bash", "report_to_parent"],
} as ConversationSnapshot["agent"];

const usage = {
  models: {
    "openrouter/example/model": { totalTokens: 48_210, cost: { total: 0.0412 } },
  },
  tools: {},
} as unknown as ConversationSnapshot["usage"];

const snapshot = (id: number, more: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
  id,
  entries: [],
  earlier: false,
  gaps: [],
  live: null,
  tools: [],
  compactions: [],
  queued: [],
  typing: [],
  agent,
  usage,
  ...more,
});

/** Conversations 6 and 9 are empty. */
const snapshots: Readonly<Record<number, ConversationSnapshot>> = {
  // The main chat: a turn in flight, a queued message, someone typing.
  1: snapshot(1, {
    entries: [
      entry(1, 1, "user", "[kim]\nWhat is waiting for me?"),
      entry(
        1,
        2,
        "assistant",
        "One item needs you: #41 has a question about the retry limit.\n\n#38 is running and #35 is ready for review.",
      ),
      entry(1, 3, "scheduled", "Check the checks of #35."),
      entry(1, 4, "user", "[ana]\nStart work on issue #47."),
    ],
    live: { active: true, text: "" },
    queued: [{ submissionId: 1, mode: "followUp", text: "[rui]\nAnd tell me when #38 is ready." }],
    typing: ["ana"],
    agent: { ...agent, tools: undefined },
  }),
  // A worker that needs a person: tool calls in every state, an earlier page, a gap, a compaction.
  2: snapshot(2, {
    earlier: true,
    gaps: [{ kind: "gap", after: 11, upTo: 14 }] as unknown as ConversationSnapshot["gaps"],
    entries: [
      entry(2, 10, "system", "You are a worker on issue #41. Report milestones only."),
      entry(2, 11, "user", "[kim]\nRetry the webhook when GitHub answers 502."),
      entry(2, 14, "assistant", "I'll read the webhook handler first.", {
        toolCalls: [
          { callId: "a", name: "read", args: { path: "src/github/webhook.ts" } },
          { callId: "b", name: "bash", args: { command: "pnpm test github", timeout: 120 } },
        ],
      }),
      entry(
        2,
        15,
        "tool",
        "export async function handleWebhook(request: Request) {\n  // 84 lines\n}",
        {
          toolResult: { callId: "a", name: "read", isError: false, details: { lines: 84 } },
        },
      ),
      entry(2, 16, "tool", "", {
        toolResult: { callId: "b", name: "bash", isError: true },
        diagnostics: [{ severity: "error", message: "Command timed out after 120 seconds" }],
      }),
      entry(2, 17, "assistant", "", {
        toolCalls: [
          { callId: "c", name: "edit", args: { path: "src/github/webhook.ts" } },
          { callId: "d", name: "bash", args: { command: "pnpm test github" } },
          { callId: "e", name: "report_to_parent", args: { status: "blocked" } },
        ],
      }),
      entry(2, 18, "tool", "Edited 1 file.", {
        toolResult: { callId: "c", name: "edit", isError: false },
      }),
      entry(
        2,
        19,
        "compaction",
        "Earlier work: read the handler, found no retry around the delivery call.",
      ),
      entry(
        2,
        20,
        "assistant",
        "The retry works. One question: how many attempts before the agent gives up, 3 or 5?",
      ),
      entry(2, 21, "user", "[rui]\nI'd say 3, the same as the check rounds."),
    ],
    tools: [
      { callId: "d", name: "bash", status: "running", output: "RUN  test/github.test.ts" },
      { callId: "e", name: "report_to_parent", status: "pending" },
    ],
    live: { active: true, text: "Waiting for the tests before I report." },
    compactions: [
      { taskId: 12, reason: "threshold", blocking: false },
    ] as ConversationSnapshot["compactions"],
  }),
  3: snapshot(3, {
    entries: [
      entry(3, 30, "user", "[tomás]\nTrim the session list to the last 20."),
      entry(3, 31, "assistant", "On it."),
    ],
    live: {
      active: true,
      text: "Reading src/session-index.ts.",
      retry: { at: minutes(33), error: "529 overloaded" },
    },
  }),
  4: snapshot(4, {
    entries: [
      entry(4, 40, "user", "[ana]\nName the person on the pull request."),
      entry(4, 41, "assistant", "Done: the pull request body now names who asked.\n\nVERIFIED"),
    ],
  }),
  // A worker that failed.
  5: snapshot(5, {
    entries: [
      entry(5, 50, "user", "[kim]\nMask the token in tool output."),
      entry(5, 51, "event", "The sandbox stopped."),
    ],
    failure: {
      taskId: 21,
      kind: "pi.run",
      message: "Nimbus remote API returned non-JSON response (503)",
    },
  }),
  6: snapshot(6),
  7: snapshot(7, {
    entries: [
      entry(7, 70, "user", "[ana]\nDrop the unused search index."),
      entry(
        7,
        71,
        "assistant",
        "Dropped. The pull request was merged and the issue is closed.\n\nVERIFIED",
      ),
    ],
  }),
  8: snapshot(8, {
    entries: [
      entry(8, 80, "user", "[kim]\nList the files in your sandbox and report back."),
      entry(8, 81, "assistant", "The sandbox holds README.md and src/."),
      entry(8, 82, "reset", "Context reset."),
    ],
  }),
  9: snapshot(9),
};

const activity = {
  tasks: {
    "4": {
      id: 4,
      kind: "pi.run",
      conversationId: 1,
      background: false,
      abortRequested: false,
      state: { status: "waiting", phase: "tools", on: [5], policy: "allSettled" },
      conversations: [8],
    },
    "5": {
      id: 5,
      kind: "pi.tool",
      conversationId: 1,
      owner: 4,
      background: false,
      abortRequested: false,
      state: { status: "running", phase: "execute" },
      conversations: [],
    },
    "6": {
      id: 6,
      kind: "pi.generation",
      conversationId: 2,
      background: true,
      abortRequested: true,
      state: { status: "pending", phase: "start" },
      conversations: [],
    },
    "7": {
      id: 7,
      kind: "app.deliver-scheduled-instruction",
      conversationId: 1,
      background: true,
      abortRequested: false,
      state: { status: "sleeping", phase: "wait", until: minutes(600) },
      conversations: [],
    },
    "8": {
      id: 8,
      kind: "app.retired-task",
      conversationId: 3,
      background: true,
      abortRequested: false,
      state: { status: "completing", outcome: "failed" },
      blocked: "missing_task",
      conversations: [],
    },
  },
} as unknown as TaskGraph;

/** Who is in the session and which conversation each person has open. */
const people: readonly Participant[] = [
  { username: "ana", conversationId: 1 },
  { username: "kim", conversationId: 2 },
  { username: "rui", conversationId: 2 },
  { username: "tomás", conversationId: 3 },
];

/** The shape of `usePiSession`, over the fixed data above. Its actions only switch the open conversation. */
export function useFixtureSession(
  _sessionId: string,
  _username: string,
  initialConversationId?: number,
): PiSession {
  const [active, setActive] = useState(initialConversationId ?? 2);
  const offline = new URLSearchParams(window.location.search).get("state") === "offline";
  return {
    status: offline ? "failed" : "connected",
    conversations,
    activeConversationId: active,
    activeConversation: snapshots[active],
    activity: offline ? undefined : activity,
    workItems,
    people: offline ? [] : people,
    error: offline ? "The connection closed (1006). Reload to try again." : undefined,
    openConversation: setActive,
    createConversation: () => undefined,
    forkConversation: () => undefined,
    setTyping: () => undefined,
    submitPrompt: () => Promise.resolve(false),
    loadEarlier: () => undefined,
    fillGap: () => undefined,
  };
}
